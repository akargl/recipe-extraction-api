import { lookup } from "node:dns/promises";
import {
  assertPublicUrl,
  fetchHtmlPage,
  type FetchedPage,
  type FetchHtmlOptions,
  type HostnameLookup,
} from "@recipe-extraction/core";

export const nodeDnsLookup: HostnameLookup = (hostname) => lookup(hostname, { all: true });

export function assertPublicUrlNode(url: URL): Promise<void> {
  return assertPublicUrl(url, { lookupHostname: nodeDnsLookup });
}

export function fetchHtmlPageNode(url: URL, options: FetchHtmlOptions): Promise<FetchedPage> {
  return fetchHtmlPage(url, {
    ...options,
    lookupHostname: options.lookupHostname ?? nodeDnsLookup,
  });
}
