import { createClient } from "./client.ts";
export { ApiError, ExpiredRead, type Options } from "./client.ts";

declare const __AGGREGATE_API__: string;
declare const __AGGREGATE_REPORT__: string | null;

export const origin = __AGGREGATE_API__;
export const reportUrl = __AGGREGATE_REPORT__;
export const { now, suspend, communities, songs, community, post, feed, author, live } = createClient(origin);
