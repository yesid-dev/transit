/** Set by the website Worker on the questions of a page it serves to a verified crawler. */
export const CRAWLER_HEADER = "x-transit-crawler";

/** Whether Cloudflare itself verified this visitor as a crawler; its user agent alone proves nothing. */
export function isVerifiedCrawler(request: Request): boolean {
  const { cf } = request as Request & {
    cf?: { verifiedBotCategory?: unknown; botManagement?: { verifiedBot?: unknown } };
  };
  return cf?.botManagement?.verifiedBot === true ||
    (typeof cf?.verifiedBotCategory === "string" && cf.verifiedBotCategory.trim().length > 0);
}
