import type { Browser, BrowserContext, Page } from "../../../apps/web/node_modules/@playwright/test/index.js";

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
export function v2Origin(): string;
export function launchV2Browser(): Promise<Browser>;
export function signInOnce(browser: Browser, options: { jobTitle: null; localPart?: string }): Promise<{
  origin: string; storageState: StorageState; csrfToken: string; jobId: null;
}>;
export function signInOnce(browser: Browser, options?: { jobTitle?: string; localPart?: string }): Promise<{
  origin: string; storageState: StorageState; csrfToken: string; jobId: string;
}>;
export function v2Context(browser: Browser, storageState: StorageState, width: number): Promise<BrowserContext>;
export function pageApi(page: Page, path: string, options?: { method?: string; data?: unknown }): Promise<{ status: number; body: any }>;
