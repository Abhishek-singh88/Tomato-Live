import { Queue, Worker, Job } from "bullmq";
import { env } from "../../config/env.js";
import {
  createNextDispatchOffer,
  expireOfferIfPending,
} from "./service.js";

export const DISPATCH_QUEUE_NAME = "tomato-dispatch";

type DispatchJobData =
  | { type: "dispatch_order"; orderId: string; attempt?: number }
  | { type: "expire_offer"; offerId: string; orderId: string };

let dispatchQueue: Queue<DispatchJobData> | null = null;
let dispatchWorker: Worker<DispatchJobData> | null = null;

function getRedisConnectionConfig() {
  const url = new URL(env.REDIS_URL);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined,
    maxRetriesPerRequest: null as null,
  };
}

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueue) {
    dispatchQueue = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: getRedisConnectionConfig(),
      defaultJobOptions: {
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    });
  }
  return dispatchQueue;
}

export async function enqueueDispatchOrder(
  orderId: string,
  options?: { delayMs?: number; attempt?: number }
): Promise<void> {
  const queue = getDispatchQueue();
  const attempt = options?.attempt ?? 1;
  await queue.add(
    "dispatch_order",
    { type: "dispatch_order", orderId, attempt },
    {
      delay: options?.delayMs ?? 0,
      jobId: `dispatch-${orderId}-${attempt}-${Date.now()}`,
    }
  );
}

export async function enqueueOfferTimeout(
  offerId: string,
  orderId: string,
  delaySeconds = env.OFFER_TIMEOUT_SECONDS
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    "expire_offer",
    { type: "expire_offer", offerId, orderId },
    {
      delay: delaySeconds * 1000,
      jobId: `expire-${offerId}`,
    }
  );
}

export function startDispatchWorker(): Worker<DispatchJobData> {
  if (dispatchWorker) return dispatchWorker;

  dispatchWorker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job: Job<DispatchJobData>) => {
      if (job.data.type === "dispatch_order") {
        const { orderId, attempt = 1 } = job.data;
        const result = await createNextDispatchOffer(orderId);

        if (result.status === "offered") {
          await enqueueOfferTimeout(result.offer.offerId, orderId);
        } else if (result.status === "retry" && attempt < 24) {
          // Retry every 5 seconds for up to ~2 minutes if no rider is currently free
          await enqueueDispatchOrder(orderId, {
            delayMs: 5000,
            attempt: attempt + 1,
          });
        }
        return result;
      }

      if (job.data.type === "expire_offer") {
        const expiredOrderId = await expireOfferIfPending(job.data.offerId);
        if (expiredOrderId) {
          await enqueueDispatchOrder(expiredOrderId, { delayMs: 0 });
        }
        return { expiredOrderId };
      }

      return null;
    },
    {
      connection: getRedisConnectionConfig(),
      concurrency: 10,
    }
  );

  dispatchWorker.on("failed", (job, err) => {
    console.error(`[dispatch-worker] job ${job?.id} failed:`, err.message);
  });

  return dispatchWorker;
}

export async function stopDispatchWorker(): Promise<void> {
  if (dispatchWorker) {
    await dispatchWorker.close();
    dispatchWorker = null;
  }
  if (dispatchQueue) {
    await dispatchQueue.close();
    dispatchQueue = null;
  }
}
