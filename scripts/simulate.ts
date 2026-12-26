/**
 * Tomato Live Load Simulator (G2)
 * Spawns 100 moving riders (pinging every 5s) and 200 orders against a live server,
 * verifies zero double assignments and capacity enforcement.
 *
 * Usage:
 *   API_BASE_URL=http://localhost:3000 npm run simulate
 */
import crypto from "node:crypto";

const BASE_URL = process.env.API_BASE_URL || "http://localhost:3000";
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || "whsec_aiopen_r2_test";
const NUM_RIDERS = Number(process.env.SIM_RIDERS || 100);
const NUM_ORDERS = Number(process.env.SIM_ORDERS || 200);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS || 10);
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS || 50);
const RIDER_CAPACITY = Number(process.env.SIM_CAPACITY || 2);
const CENTER = { lat: 12.9716, lng: 77.5946 };

interface ActorSet {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

function signWebhook(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(`${ts}.${rawBody}`, "utf8")
    .digest("hex");
  return `t=${ts},v1=${sig}`;
}

async function jsonFetch<T>(
  path: string,
  options: RequestInit = {}
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

function jitter(base: number, max = 0.005): number {
  return base + (Math.random() * 2 - 1) * max;
}

async function main() {
  console.log(`Starting Tomato Live simulator against ${BASE_URL}`);
  console.log(
    `Config: ${NUM_RIDERS} riders (cap=${RIDER_CAPACITY}), ${NUM_ORDERS} orders, ${NUM_RESTAURANTS} restaurants`
  );

  // 1. Seed actors
  const seed = await jsonFetch<ActorSet>("/api/eval/actors", {
    method: "POST",
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    }),
  });
  if (seed.status !== 201 && seed.status !== 200) {
    throw new Error(`Failed to seed actors: HTTP ${seed.status} ${JSON.stringify(seed.data)}`);
  }
  const { riders, restaurants, customers } = seed.data;
  console.log(`Seeded ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  // Track rider positions
  const riderPos = new Map(
    riders.map((r) => [r.id, { lat: jitter(CENTER.lat, 0.01), lng: jitter(CENTER.lng, 0.01) }])
  );

  let running = true;
  const assignedOrderToRider = new Map<string, string>();
  const riderAssignedCount = new Map<string, number>();
  let doubleAssignments = 0;
  let capacityViolations = 0;
  const acceptLatencies: number[] = [];

  // 2. Start moving riders loop (ping every 5s)
  const pingAllRiders = async () => {
    await Promise.allSettled(
      riders.map(async (r) => {
        const pos = riderPos.get(r.id)!;
        pos.lat += (Math.random() - 0.5) * 0.0005;
        pos.lng += (Math.random() - 0.5) * 0.0005;
        await jsonFetch(`/api/riders/${r.id}/location`, {
          method: "POST",
          headers: { Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: pos.lat, lng: pos.lng }),
        });
      })
    );
  };

  await pingAllRiders();
  const pingTimer = setInterval(() => {
    if (running) void pingAllRiders();
  }, 5000);

  // 3. Poll offers and accept them
  const acceptLoop = async () => {
    while (running) {
      await Promise.allSettled(
        riders.map(async (r) => {
          const offersRes = await jsonFetch<{
            offers: Array<{ offer_id: string; order_id: string }>;
          }>(`/api/riders/${r.id}/offers`, {
            headers: { Authorization: `Bearer ${r.token}` },
          });
          if (offersRes.status !== 200 || !offersRes.data?.offers?.length) return;

          for (const offer of offersRes.data.offers) {
            const t0 = Date.now();
            const acc = await jsonFetch<{ active_orders_count: number; capacity: number }>(
              `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
              {
                method: "POST",
                headers: { Authorization: `Bearer ${r.token}` },
              }
            );
            if (acc.status === 200) {
              acceptLatencies.push(Date.now() - t0);
              const existing = assignedOrderToRider.get(offer.order_id);
              if (existing && existing !== r.id) {
                doubleAssignments++;
              } else {
                assignedOrderToRider.set(offer.order_id, r.id);
              }
              const count = (riderAssignedCount.get(r.id) ?? 0) + 1;
              riderAssignedCount.set(r.id, count);
              if (acc.data.active_orders_count > acc.data.capacity) {
                capacityViolations++;
              }
            }
          }
        })
      );
      await new Promise((res) => setTimeout(res, 1000));
    }
  };
  const acceptPromise = acceptLoop();

  // 4. Create orders, pay via signed webhook, move PLACED -> ACCEPTED -> READY
  let created = 0;
  let paid = 0;
  let ready = 0;

  const batchSize = 20;
  for (let i = 0; i < NUM_ORDERS; i += batchSize) {
    const batch = Array.from({ length: Math.min(batchSize, NUM_ORDERS - i) }, (_, j) => i + j);
    await Promise.all(
      batch.map(async (idx) => {
        const cust = customers[idx % customers.length];
        const rest = restaurants[idx % restaurants.length];
        const orderRes = await jsonFetch<{ id: string }>("/api/orders", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cust.token}`,
            "Idempotency-Key": `sim-${Date.now()}-${idx}`,
          },
          body: JSON.stringify({
            restaurant_id: rest.id,
            total: 150 + (idx % 10) * 25,
          }),
        });
        if (orderRes.status !== 201 && orderRes.status !== 200) return;
        created++;
        const orderId = orderRes.data.id;

        const whBody = JSON.stringify({
          id: `sim_evt_${Date.now()}_${idx}`,
          type: "payment.succeeded",
          data: { order_id: orderId, amount: 150 + (idx % 10) * 25 },
        });
        const whRes = await jsonFetch("/api/payments/webhook", {
          method: "POST",
          headers: { "X-Signature": signWebhook(whBody) },
          body: whBody,
        });
        if (whRes.status !== 200) return;
        paid++;

        const accRes = await jsonFetch(`/api/orders/${orderId}/status`, {
          method: "POST",
          headers: { Authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: "ACCEPTED" }),
        });
        if (accRes.status !== 200) {
          if (idx === 0) console.error("ACCEPT failed:", accRes.status, accRes.data);
          return;
        }

        const readyRes = await jsonFetch(`/api/orders/${orderId}/status`, {
          method: "POST",
          headers: { Authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: "READY" }),
        });
        if (readyRes.status === 200) {
          ready++;
        } else if (idx === 0) {
          console.error("READY failed:", readyRes.status, readyRes.data);
        }
      })
    );
  }

  // Wait for dispatch worker to finish assigning offers
  console.log(`All orders marked READY (${ready}/${NUM_ORDERS}). Waiting for dispatch...`);
  await new Promise((res) => setTimeout(res, 15_000));

  running = false;
  clearInterval(pingTimer);
  await acceptPromise;

  acceptLatencies.sort((a, b) => a - b);
  const p50 = acceptLatencies[Math.floor(acceptLatencies.length * 0.5)] ?? 0;
  const p95 = acceptLatencies[Math.floor(acceptLatencies.length * 0.95)] ?? 0;

  console.log("\n=== Simulation Report ===");
  console.log(`Orders created:       ${created}`);
  console.log(`Orders paid:          ${paid}`);
  console.log(`Orders ready:         ${ready}`);
  console.log(`Orders assigned:      ${assignedOrderToRider.size}`);
  console.log(`Double assignments:   ${doubleAssignments}`);
  console.log(`Capacity violations:  ${capacityViolations}`);
  console.log(`Accept latency p50:   ${p50} ms`);
  console.log(`Accept latency p95:   ${p95} ms`);

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Simulator error:", err);
  process.exit(1);
});
