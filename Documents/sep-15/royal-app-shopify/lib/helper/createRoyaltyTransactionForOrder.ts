import prisma from "@/lib/db/prisma-connect";
import { findSessionsByShop } from "@/lib/db/session-storage";
import { convertCurrency } from "@/lib/config/currency-utils";

const API_VERSION = "2025-07";

interface CreateRoyaltyTxParams {
  shop: string;
  orderId: string;
  orderName: string;
  productId: string;
  description: string;
  price: number;
  currency: string;
  royaltyPercentage: number;
  designerId: string;
}

type SessionType = {
  accessToken: string;
  shop: string;
  id: string;
  scope?: string;
  state?: string;
  isOnline?: boolean;
  expires?: string | undefined;
};

async function getActiveRoyaltySubscriptionByShop(shop: string) {
  const normalizedShop = shop.toLowerCase();
  const record = await prisma.royaltySubscription.findFirst({
    where: { shop: normalizedShop, status: "active" },
  });
  if (!record)
    throw new Error(`No active royalty subscription found for shop: ${shop}`);
  return record;
}

export async function createRoyaltyTransactionForOrder({
  shop,
  orderId,
  orderName,
  productId,
  description,
  price, // raw amount (INR, etc.)
  currency,
  royaltyPercentage,
  designerId,
}: CreateRoyaltyTxParams) {
  // 1️⃣ Skip if price invalid
  if (typeof price !== "number" || isNaN(price) || price <= 0) {
    console.warn(
      `⚠️ Skipping royalty transaction for product ${productId}, invalid price: ${price}`,
    );
    return null;
  }
  console.log("price-------------------------", price);

  // 2️⃣ Convert to USD for Shopify usage charge
  // 2️⃣ Convert to USD for Shopify usage charge
  let priceInUSD = await convertCurrency(price, currency, "USD");
  priceInUSD = Number(priceInUSD.toFixed(2)); // round properly
  if (isNaN(priceInUSD) || priceInUSD <= 0) {
    console.warn(
      `⚠️ Skipping royalty transaction for product ${productId}, conversion failed: ${price} ${currency}`,
    );
    return null;
  }
  console.log(`💵 Final charge amount for Shopify: ${priceInUSD} USD`);

  // 3️⃣ Check if transaction already exists
  const existingTx = await prisma.royaltyTransaction.findUnique({
    where: {
      shop_orderId_productId_designerId: {
        shop,
        orderId,
        productId,
        designerId: designerId || "",
      },
    },
  });
  if (existingTx) return existingTx;

  // 4️⃣ Create Shopify usage charge with USD amount
  const subscriptionRecord = await getActiveRoyaltySubscriptionByShop(shop);
  const chargeId = subscriptionRecord.chargeId!;
  const sessions = (await findSessionsByShop(shop)) as
    | SessionType[]
    | SessionType
    | null;
  const token = Array.isArray(sessions)
    ? sessions[0]?.accessToken
    : sessions?.accessToken;

  if (!token) {
    console.error(`❌ No access token found for shop: ${shop}`);
    throw new Error(`No access token found for shop: ${shop}`);
  }

  console.log(
    `🔑 Using chargeId=${chargeId}, posting usage_charge with price=${priceInUSD} USD`,
  );

  let usageChargeData;
  try {
    const resp = await fetch(
      `https://${shop}/admin/api/${API_VERSION}/recurring_application_charges/${chargeId}/usage_charges.json`,
      {
        method: "POST",
        headers: {
          "X-Shopify-Access-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          usage_charge: {
            description,
            price: priceInUSD, // must be the converted USD
          },
        }),
      },
    );

    const data = await resp.json();

    if (!resp.ok || !data.usage_charge) {
      console.error("❌ Shopify usage charge failed:", data);
      throw new Error(`Shopify usage charge failed: ${JSON.stringify(data)}`);
    }

    usageChargeData = data.usage_charge;
    console.log(
      `✅ Shopify usage charge created [id=${usageChargeData.id}, price=${usageChargeData.price} USD]`,
    );
  } catch (err) {
    console.error("❌ Error creating Shopify usage charge:", err);
    throw err;
  }

  // 5️⃣ Save transaction in DB
  const royaltyTransaction = await prisma.royaltyTransaction.create({
    data: {
      shop,
      shopifyTransactionChargeId: usageChargeData.id.toString(),
      orderId,
      productId,
      orderName,
      description: usageChargeData.description,
      price: {
        storeprice: price,
        storeCurrency: currency,
        usd: parseFloat(usageChargeData.price), 
      },
      currency: "USD",
      balanceUsed: parseFloat(usageChargeData.balance_used ?? "0"),
      balanceRemaining: parseFloat(usageChargeData.balance_remaining ?? "0"),
      royaltyPercentage,
      designerId: designerId || null,
      createdAt: new Date(usageChargeData.created_at),
    },
  });

  console.log(
    `✅ RoyaltyTransaction created [txId=${royaltyTransaction.id}, orderId=${orderId}, price=${royaltyTransaction.price} USD]`,
  );

  return royaltyTransaction;
}
