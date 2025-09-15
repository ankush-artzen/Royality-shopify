import "@shopify/shopify-api/adapters/node";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { findSessionsByShop } from "@/lib/db/session-storage";
import prisma from "@/lib/db/prisma-connect";

const API_VERSION = "2025-07";

/**
 * Convert USD → target currency using exchangerate.host.
 * Falls back to USD or a static rate if API fails.
 */
async function convertFromUsd(amount: number, targetCurrency: string): Promise<number> {
  if (!amount || !targetCurrency || targetCurrency.toUpperCase() === "USD") {
    console.log("💱 No conversion needed, returning USD amount:", amount);
    return amount;
  }

  try {
    console.log(`💱 Converting ${amount} USD → ${targetCurrency}`);
    const resp = await fetch(
      `https://api.exchangerate.host/convert?from=USD&to=${targetCurrency}&amount=${amount}`
    );
    const data = await resp.json();

    if (data?.result) {
      console.log(`✅ Conversion result: ${data.result} ${targetCurrency}`);
      return parseFloat(data.result.toFixed(2));
    }

    console.warn("⚠️ Currency API gave no result, fallback to static rate:", data);
    if (targetCurrency === "INR") {
      const fallback = parseFloat((amount * 83.5).toFixed(2));
      console.log(`↩️ Fallback conversion: ${fallback} ${targetCurrency}`);
      return fallback;
    }

    return amount;
  } catch (err) {
    console.error("💥 Currency conversion error:", err);

    if (targetCurrency === "INR") {
      const fallback = parseFloat((amount * 83.5).toFixed(2));
      console.log(`↩️ Fallback conversion (static): ${fallback} ${targetCurrency}`);
      return fallback;
    }

    return amount;
  }
}

export async function POST(req: NextRequest) {
  console.log("===== 🟢 Royalty Create Handler START =====");
  console.log("➡️ Incoming request URL:", req.url);

  let body: any = {};
  try {
    body = await req.json();
    console.log("📦 Parsed request body:", JSON.stringify(body, null, 2));
  } catch {
    console.warn("⚠️ No JSON body found, using query params only");
  }

  try {
    const { name, price, cappedAmount, terms, test } = body;
    const url = new URL(req.url);
    const queryShop = url.searchParams.get("shop");
    const queryHost = url.searchParams.get("host");

    console.log("🔎 Extracted params:", {
      bodyShop: body?.shop,
      queryShop,
      queryHost,
      name,
      price,
      cappedAmount,
      terms,
      test,
    });

    // 🍪 Cookie store
    const cookieStore = cookies();
    console.log(
      "🍪 Cookie store keys:",
      Array.from(cookieStore.getAll()).map((c) => c.name)
    );

    // 🏪 Resolve shop
    const shop = body?.shop || queryShop || cookieStore.get("shop")?.value;
    console.log("🏪 Resolved shop:", shop);

    if (!shop) {
      console.error("❌ No shop provided in body/query/cookie");
      return NextResponse.json({ error: "shop is required" }, { status: 400 });
    }

    // 🔑 Resolve token
    const dbSessions = await findSessionsByShop(shop);
    console.log("🗄️ DB sessions found:", dbSessions?.length || 0);
    const token =
      dbSessions?.[0]?.accessToken || cookieStore.get("accessToken")?.value;
    console.log("🔑 Token resolved:", token ? "✅ Found" : "❌ Missing");

    if (!token) {
      return NextResponse.json(
        { error: "No access token available for shop" },
        { status: 401 }
      );
    }

    // 🛑 Validate required fields
    if (!name || price === undefined) {
      console.error("❌ Missing required fields:", { name, price });
      return NextResponse.json(
        { error: "name and price are required" },
        { status: 400 }
      );
    }

    // ℹ️ Ensure host param
    const hostParam =
      queryHost ||
      Buffer.from(`${shop}/admin`, "utf8").toString("base64").replace(/=/g, "");
    console.log("ℹ️ Using host param:", hostParam);

    // 📤 Build Shopify payload
    const bodyPayload: any = {
      recurring_application_charge: {
        name,
        price,
        return_url: `${process.env.HOST?.replace(/\/$/, "")}/api/royality/callback?shop=${shop}&host=${hostParam}`,
        test: test ?? true,
      },
    };

    // Free plan handling
    if (parseFloat(String(price)) === 0.0) {
      console.log("ℹ️ Free plan detected → checking cappedAmount + terms");
      if (!cappedAmount || !terms) {
        console.error("❌ Missing cappedAmount/terms for free plan");
        return NextResponse.json(
          { error: "For price=0.00, cappedAmount and terms are required" },
          { status: 400 }
        );
      }
      bodyPayload.recurring_application_charge.capped_amount = cappedAmount;
      bodyPayload.recurring_application_charge.terms = terms;
    }

    console.log("📤 Sending request to Shopify:", JSON.stringify(bodyPayload, null, 2));

    // 🌐 Call Shopify API
    const shopifyUrl = `https://${shop}/admin/api/${API_VERSION}/recurring_application_charges.json`;
    console.log("🌐 Shopify API endpoint:", shopifyUrl);

    const resp = await fetch(shopifyUrl, {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bodyPayload),
    });

    console.log("📡 Shopify response status:", resp.status);
    const data = await resp.json();
    console.log("📥 Shopify response JSON:", JSON.stringify(data, null, 2));

    if (!resp.ok) {
      console.error("❌ Shopify API returned error");
      return NextResponse.json(
        { error: "Shopify error", details: data },
        { status: resp.status }
      );
    }

    const rac = data?.recurring_application_charge;
    console.log("📊 Parsed RAC object:", rac);

    if (!rac?.confirmation_url) {
      console.error("❌ Missing confirmation_url in response");
      return NextResponse.json(
        { error: "Missing confirmation_url from Shopify" },
        { status: 502 }
      );
    }

    console.log("✅ Charge created successfully:", rac.confirmation_url);

    // 💲 Handle capped amount + currency
    const cappedAmountUsd = rac?.capped_amount
      ? parseFloat(rac.capped_amount)
      : null;
    console.log("💲 Capped amount (USD):", cappedAmountUsd);

    const displayCurrency = "INR";
    const cappedAmountConverted = cappedAmountUsd
      ? await convertFromUsd(cappedAmountUsd, displayCurrency)
      : null;

    console.log(
      `💲 Capped amount: ${cappedAmountUsd} USD → ${cappedAmountConverted} ${displayCurrency}`
    );

    // 🗄️ Save/Update subscription
    try {
      console.log("🗄️ Upserting subscription for shop:", shop);
      const saved = await prisma.royaltySubscription.upsert({
        where: { shop },
        update: {
          chargeId: String(rac.id),
          planName: rac.name,
          cappedAmount: cappedAmountConverted,
          currency: displayCurrency,
          status: rac.status,
          test: rac.test,
        },
        create: {
          shop,
          chargeId: String(rac.id),
          planName: rac.name,
          cappedAmount: cappedAmountConverted,
          currency: displayCurrency,
          status: rac.status,
          test: rac.test,
        },
      });
      console.log("✅ Subscription saved:", saved);
    } catch (dbErr) {
      console.error("💥 Failed to save subscription in DB:", dbErr);
    }

    console.log("===== 🟢 Royalty Create Handler END =====");
    return NextResponse.json({ confirmationUrl: rac.confirmation_url, rac });
  } catch (e: any) {
    console.error("💥 Unexpected error:", e);
    console.log("===== 🔴 Royalty Create Handler CRASH =====");
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
