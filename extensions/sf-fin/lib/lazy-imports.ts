/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Lazy Salesforce module loaders for SF Fin.
 *
 * SF Fin loads the Salesforce connection and org modules on first use, so
 * OMP's boot stays free of the Salesforce SDK. Each loader shares one import
 * promise across callers, so parallel sf_fin salesforce calls (readiness and
 * observe in one batch) start a module's load once and all get it whole. A
 * failed load is not cached, so the next call retries it.
 */

/** Share one in-flight or finished `load()` across callers; retry after a failure. */
export function lazyOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let shared: Promise<T> | undefined;
  return () => {
    shared ??= load().catch((error: unknown) => {
      shared = undefined;
      throw error;
    });
    return shared;
  };
}

export const loadSfConn = lazyOnce(() => import("../../../lib/common/sf-conn/index.ts"));
export const loadFinSalesforceOrg = lazyOnce(() => import("./salesforce/org.ts"));
export const loadTokenTransfer = lazyOnce(() => import("./salesforce/token-transfer.ts"));
export const loadTokenTransferBrowser = lazyOnce(
  () => import("./salesforce/token-transfer-browser.ts"),
);
