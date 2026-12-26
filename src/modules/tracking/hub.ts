import { redisSubscriber, REDIS_KEYS } from "../../lib/redis.js";

export type TrackListener = (payload: string) => void;

class TrackingHub {
  private listeners = new Map<string, Set<TrackListener>>();
  private initialized = false;

  private ensureInitialized() {
    if (this.initialized) return;
    this.initialized = true;

    redisSubscriber.on("message", (channel, message) => {
      const set = this.listeners.get(channel);
      if (!set || set.size === 0) return;
      for (const listener of set) {
        try {
          listener(message);
        } catch {
          // Isolate faulty client listener
        }
      }
    });
  }

  async subscribe(orderId: string, listener: TrackListener): Promise<() => Promise<void>> {
    this.ensureInitialized();
    const channel = REDIS_KEYS.orderTrackChannel(orderId);

    let set = this.listeners.get(channel);
    const needsRedisSubscribe = !set;
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);

    if (needsRedisSubscribe) {
      try {
        if (redisSubscriber.status === "wait") {
          await redisSubscriber.connect();
        }
        await redisSubscriber.subscribe(channel);
      } catch {
        // Ignore subscribe errors during degraded mode; snapshot still delivered
      }
    }

    return async () => {
      const current = this.listeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(channel);
        try {
          await redisSubscriber.unsubscribe(channel);
        } catch {
          // Ignore unsubscribe errors on shutdown
        }
      }
    };
  }

  listenerCount(orderId: string): number {
    return this.listeners.get(REDIS_KEYS.orderTrackChannel(orderId))?.size ?? 0;
  }
}

export const trackingHub = new TrackingHub();

export function formatSseEvent(eventName: string, data: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}
