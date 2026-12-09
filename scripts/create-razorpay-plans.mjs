#!/usr/bin/env node
// Verify and reuse two existing TEST plans. No Razorpay writes. Annual uses orders.
const plans = [["starter", 99900], ["pro", 249900]];
const [starter, pro, ...extra] = process.argv.slice(2);
const ids = [starter, pro];
const { RAZORPAY_KEY_ID: key, RAZORPAY_KEY_SECRET: secret } = process.env;

if (!key?.startsWith("rzp_test_") || !secret) {
  console.error("Razorpay test credentials are required. Live credentials are not accepted.");
  process.exit(1);
}
if (extra.length || !ids.every((id) => /^plan_[A-Za-z0-9]+$/.test(id ?? "")) || starter === pro) {
  console.error("Usage: node scripts/create-razorpay-plans.mjs <starter-test-plan-id> <pro-test-plan-id>");
  process.exit(1);
}

try {
  const authorization = "Basic " + Buffer.from(`${key}:${secret}`).toString("base64");
  for (const [i, [name, amount]] of plans.entries()) {
    const result = await fetch(`https://api.razorpay.com/v1/plans/${ids[i]}`, {
      headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (!result.ok) throw new Error(`${name}: provider returned HTTP ${result.status}`);
    const row = await result.json();
    if (row.id !== ids[i] || row.period !== "monthly" || row.interval !== 1 ||
        row.item?.amount !== amount || row.item?.currency !== "INR") {
      throw new Error(`${name}: test plan does not match the expected monthly price and currency`);
    }
  }
  console.log("-- For the local test database ONLY. Annual checkout does not use a plan ID.");
  for (const [i, [name]] of plans.entries()) {
    console.log(`update public.subscription_plans set razorpay_plan_id = '${ids[i]}' where id = '${name}';`);
  }
} catch (error) {
  console.error(`Plan verification failed: ${error.message}`);
  process.exitCode = 1;
}
