import { NextFunction, Request, Response } from "express";
import { config } from "../config";
import { logger } from "../lib/logger";
import { redisRateLimitClient } from "./redis";

const LIMITER_KEY = "selfhosted_ssm:scrape-search-map";

function isSelfHosted(): boolean {
  return process.env.USE_DB_AUTHENTICATION !== "true";
}

export function formatSelfHostedRateLimitError(
  retryAfterSeconds: number,
): string {
  const points = config.SELF_HOSTED_RATE_LIMIT_POINTS;
  const duration = config.SELF_HOSTED_RATE_LIMIT_DURATION;
  return `自托管限流：scrape、search、map 合计每 ${duration} 秒最多 ${points} 次。请在 ${retryAfterSeconds} 秒后再试。`;
}

export async function selfHostedScrapeSearchMapRateLimit(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!isSelfHosted()) {
    next();
    return;
  }

  const points = config.SELF_HOSTED_RATE_LIMIT_POINTS;
  const duration = config.SELF_HOSTED_RATE_LIMIT_DURATION;

  try {
    const count = await redisRateLimitClient.incr(LIMITER_KEY);
    if (count === 1) {
      await redisRateLimitClient.expire(LIMITER_KEY, duration);
    }
    if (count > points) {
      const ttl = await redisRateLimitClient.ttl(LIMITER_KEY);
      const retryAfterSeconds = Math.max(1, ttl);
      const error = formatSelfHostedRateLimitError(retryAfterSeconds);
      logger.warn("Self-hosted scrape/search/map rate limit exceeded", {
        retryAfterSeconds,
        points,
        duration,
      });
      res.set("Retry-After", String(retryAfterSeconds));
      res.status(429).json({
        success: false,
        code: "RATE_LIMIT_EXCEEDED",
        error,
      });
      return;
    }
    next();
  } catch (err) {
    logger.warn("Self-hosted rate limiter failed open", { err });
    next();
  }
}
