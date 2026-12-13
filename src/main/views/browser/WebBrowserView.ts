import { session, WebContentsView } from "electron";
import { PATREON_URL } from "../../Constants";
import type {
  PatreonPageAnalysis,
  PatreonPageAnalysisResult
} from "../../PatreonPageAnalyzer";
import PatreonPageAnalyzer from "../../PatreonPageAnalyzer";
import type { PageInfo } from "../../types/UIConfig";
import type { WebBrowserPageNavigatedInfo } from "../../types/MainEvents";
import normalizeUrl from "normalize-url";
import { anonymizeProxy, closeAnonymizedProxy } from "proxy-chain";
import portfinder from "portfinder";
import type {
  PostDownloaderBootstrapData,
  ProductDownloaderBootstrapData
} from "patreon-dl/dist";

// Interval between attempts to obtain page data
const ANALYZE_PAGE_POLL_INTERVAL = 300;
// Settle for the best result obtained so far once page content has not
// changed for this many consecutive polls...
const ANALYZE_PAGE_MAX_UNCHANGED_POLLS = 5;
// ...or this much time has passed, whichever comes first.
const ANALYZE_PAGE_TIMEOUT = 15000;
// Delay before re-emitting page info following cookie changes
const COOKIE_CHANGE_DEBOUNCE = 500;

const EMPTY_ANALYSIS_RESULT: PatreonPageAnalysisResult = {
  normalizedURL: null,
  target: null,
  tiers: null,
  campaignId: null
};

function isPatreonCookie(cookie: Electron.Cookie) {
  return (
    !!cookie.domain &&
    (cookie.domain === "patreon.com" || cookie.domain.endsWith(".patreon.com"))
  );
}

function createAbortError() {
  const err = Error("Aborted");
  err.name = "AbortError";
  return err;
}

export default class WebBrowserView extends WebContentsView {
  static #userAgent: string = "";

  #lastLoadedURL: string | null;
  #lastPageInfo: PageInfo | null;
  #cookieChangeTimer: NodeJS.Timeout | null;
  #analyzePageAbortController: AbortController | null;
  #proxy: {
    url: string;
    anonymizedURL: string;
    rejectUnauthorizedTLS: boolean;
  } | null;

  constructor(partition?: string) {
    super({
      webPreferences: {
        sandbox: true,
        partition
      }
    });
    this.#lastLoadedURL = null;
    this.#lastPageInfo = null;
    this.#cookieChangeTimer = null;
    this.#analyzePageAbortController = null;
    this.#proxy = null;
    this.#registerListeners();
  }

  static setUserAgent(userAgent: string) {
    this.#userAgent = userAgent;
    session.defaultSession.webRequest.onBeforeSendHeaders(null);
    session.defaultSession.webRequest.onBeforeSendHeaders(
      (details, callback) => {
        details.requestHeaders["User-Agent"] = userAgent;
        callback({ requestHeaders: details.requestHeaders });
      }
    );
  }

  async #loadURL(url: string) {
    await this.webContents.loadURL(url);
  }

  #normalizeNavigatedURL(url: string) {
    try {
      return normalizeUrl(url, { defaultProtocol: "https" });
    } catch {
      return url;
    }
  }

  async gotoURL(url: string) {
    try {
      await this.#loadURL(this.#normalizeNavigatedURL(url));
    } catch (_error) {
      // Do nothing - let errors be shown within the page
    }
  }

  goBack() {
    if (this.webContents.navigationHistory.canGoBack()) {
      this.webContents.navigationHistory.goBack();
    }
  }

  goForward() {
    if (this.webContents.navigationHistory.canGoForward()) {
      this.webContents.navigationHistory.goForward();
    }
  }

  openDevTools() {
    this.webContents.openDevTools();
  }

  closeDevTools() {
    this.webContents.closeDevTools();
  }

  clearSessionData() {
    return this.webContents.session.clearStorageData();
  }

  reload() {
    return this.webContents.reload();
  }

  #registerListeners() {
    this.webContents.on("did-navigate-in-page", async (e, url, isMainFrame) => {
      // In-page navigation within a subframe (e.g. an embedded video player)
      // says nothing about the page itself. Without this check, it would abort
      // analysis of the page in progress, so that neither target nor cookie
      // gets reported.
      if (!isMainFrame) {
        return;
      }
      if (this.#analyzePageAbortController) {
        this.#analyzePageAbortController.abort();
        this.#analyzePageAbortController = null;
      }
      if (!url.startsWith(PATREON_URL)) {
        this.#emitPageNavigatedEvent(url);
        const checkAbortController = (this.#analyzePageAbortController =
          new AbortController());
        // Sometimes creators have their own domain names, so we also need to check
        // if it is a Patreon-page.
        try {
          if (!(await this.#isPatreonPage(checkAbortController.signal))) {
            this.#lastLoadedURL = null;
            await this.#emitEmptyPageInfoEvent();
            return;
          }
          console.debug(
            `WebBrowserView: custom domain Patreon page detected: ${url}`
          );
        } catch (error: unknown) {
          if (error instanceof Error && error.name === "AbortError") {
            return;
          }
          console.error(
            `Failed to check if "${url}" is a Patreon page:`,
            error
          );
        } finally {
          // Only clear if not already replaced by a subsequent navigation
          if (this.#analyzePageAbortController === checkAbortController) {
            this.#analyzePageAbortController = null;
          }
        }
      }
      const normalizedNavigatedURL = this.#normalizeNavigatedURL(url);
      if (this.#isCloudflareChallengePage(url)) {
        console.debug(
          `WebBrowserView: detected Cloudflare challenge page, skipping analysis`
        );
        this.#lastLoadedURL = null;
        this.#emitPageNavigatedEvent(url);
        await this.#emitEmptyPageInfoEvent();
        return;
      }
      console.debug(`WebBrowserView: target changed: ${url}`);
      if (
        this.#lastLoadedURL !== null &&
        this.#lastLoadedURL !== normalizedNavigatedURL
      ) {
        e.preventDefault();
        this.#lastLoadedURL = normalizedNavigatedURL;
        console.debug(
          `WebBrowserView: reloading page to get updated bootstrap data...`
        );
        await this.#loadURL(url);
        return;
      }
      this.#emitPageNavigatedEvent(url);
      const analyzeAbortController = (this.#analyzePageAbortController =
        new AbortController());
      try {
        const cookie = await this.#getCookie();
        console.debug(`WebBrowserView: run PatreonPageAnalyzer on "${url}"`);
        const analysis = await this.#analyzePage(
          analyzeAbortController.signal,
          cookie
        );
        console.debug(
          `WebBrowserView: got the following from page:`,
          JSON.stringify(
            {
              "url (normalized)": analysis?.normalizedURL || null,
              target: analysis?.target?.description || "None identified",
              cookie:
                cookie ?
                  cookie.substring(0, Math.min(cookie.length, 20)) + "..."
                : "None found",
              tiers:
                analysis?.tiers ?
                  analysis.tiers.map((tier) => tier.title).join(", ")
                : "None found"
            },
            null,
            2
          )
        );
        // Analysis can take a while; get latest cookie.
        const latestCookie = await this.#getCookie();
        if (analyzeAbortController.signal.aborted) {
          return;
        }
        this.#emitPageInfoEvent(analysis, latestCookie);
      } catch (error: unknown) {
        if (error instanceof Error && error.name === "AbortError") {
          return;
        }
        console.error(`Failed to obtain boostrap data from "${url}":`, error);
        // Don't leave the previous page's info (if any) in place
        if (!analyzeAbortController.signal.aborted) {
          await this.#emitEmptyPageInfoEvent().catch(() => {});
        }
      } finally {
        this.#lastLoadedURL = normalizedNavigatedURL;
        // Only clear if not already replaced by a subsequent navigation
        if (this.#analyzePageAbortController === analyzeAbortController) {
          this.#analyzePageAbortController = null;
        }
      }
    });
    this.webContents.session.cookies.on("changed", this.#onCookieChanged);
    this.webContents.on("did-create-window", async (win, details) => {
      if (details.url.startsWith(PATREON_URL)) {
        win.close();
        this.#lastLoadedURL = this.#normalizeNavigatedURL(details.url);
        await this.#loadURL(details.url);
      }
    });
    this.webContents.on(
      "did-fail-load",
      async (e, code, description, url, isMainFrame) => {
        // Ignore code -3 that is thrown occasionally when loading Patreon
        // homepage (when not logged in). This is possibly due to the reloading
        // mechanism in `did-navigate-page`, leading to some scripts
        // trying to send data through closed requests.
        if (!isMainFrame || code === -3) {
          return;
        }
        e.preventDefault();
        const msg = `Failed to load URL "${url}" with error: ${code}${description ? ` ${description.replaceAll("'", '"')}` : ""}`;
        await this.webContents.executeJavaScript(`
        document.clear();
        const msg = '${msg}';
        if (document.body) {
          document.body.innerHTML = '<div style="padding: 5px; font-size: large;">${msg}</div>';
        }
        else {
          alert(msg);
        }
      `);
        this.#emitPageNavigatedEvent(url);
        await this.#emitEmptyPageInfoEvent();
      }
    );
  }

  async #emitEmptyPageInfoEvent() {
    this.#emitPageInfoEvent(
      {
        status: "complete",
        normalizedURL: null,
        target: null,
        tiers: null,
        campaignId: null
      },
      await this.#getCookie()
    );
  }

  async setProxy(url: string, rejectUnauthorizedTLS: boolean) {
    await this.webContents.session.closeAllConnections();
    await this.#closeProxy();
    if (!url.trim()) {
      await this.webContents.session.setProxy({
        proxyRules: ""
      });
      return;
    }
    const anonymizedProxyURL = await anonymizeProxy({
      url,
      port: await portfinder.getPortPromise(),
      ignoreProxyCertificate: !rejectUnauthorizedTLS
    });
    this.#proxy = {
      url,
      anonymizedURL: anonymizedProxyURL,
      rejectUnauthorizedTLS
    };
    await this.webContents.session.setProxy({
      proxyRules: anonymizedProxyURL
    });
    this.webContents.reload();
  }

  async #closeProxy() {
    if (this.#proxy) {
      await closeAnonymizedProxy(this.#proxy.anonymizedURL, true);
      this.#proxy = null;
    }
  }

  #isCloudflareChallengePage(url: string) {
    const qs = new URLSearchParams(new URL(url).search);
    for (const param of qs.keys()) {
      if (param.startsWith("__cf_chl_") || param.startsWith("cf_clearance")) {
        return true;
      }
    }
    return false;
  }

  #isPatreonPage(signal: AbortSignal) {
    return new Promise<boolean>((resolve, reject) => {
      let lastObtainedHTML = "";
      const __setTimer = (rt = 1) =>
        setTimeout(async () => {
          const html = await this.webContents.executeJavaScript(
            "document.body.innerHTML"
          );
          if (signal.aborted) {
            const err = Error("Aborted");
            err.name = "AbortError";
            reject(err);
            return;
          }
          if (lastObtainedHTML !== html) {
            const isPatreonPage = await PatreonPageAnalyzer.isPatreonPage(html);
            if (isPatreonPage) {
              resolve(true);
              return;
            }
            lastObtainedHTML = html;
            __setTimer();
          } else if (rt < 5) {
            __setTimer(rt + 1);
          } else {
            // Page has not changed in approx 1.5s
            resolve(false);
          }
        }, 300);

      __setTimer();
    });
  }

  #emitPageNavigatedEvent(url: string) {
    this.emitWebBrowserViewEvent("pageNavigated", {
      url,
      canGoBack: this.webContents.navigationHistory.canGoBack(),
      canGoForward: this.webContents.navigationHistory.canGoForward()
    });
  }

  #emitPageInfoEvent(
    analysis: PatreonPageAnalysis & { status: "complete" },
    cookie: string
  ) {
    let bootstrapData:
      | PostDownloaderBootstrapData
      | ProductDownloaderBootstrapData
      | null = null;
    switch (analysis.target?.type) {
      case "post": {
        bootstrapData = {
          type: "post",
          targetURL: analysis.normalizedURL || "",
          postFetch: {
            type: "single",
            postId: analysis.target.postId
          }
        };
        break;
      }
      case "postsByUser": {
        bootstrapData = {
          type: "post",
          targetURL: analysis.normalizedURL || "",
          postFetch: {
            type: "byUser",
            vanity: analysis.target.vanity,
            campaignId: analysis.campaignId || undefined
          }
        };
        break;
      }
      case "postsByUserId": {
        bootstrapData = {
          type: "post",
          targetURL: analysis.normalizedURL || "",
          postFetch: {
            type: "byUserId",
            userId: analysis.target.userId,
            campaignId: analysis.campaignId || undefined
          }
        };
        break;
      }
      case "postsByCollection": {
        bootstrapData = {
          type: "post",
          targetURL: analysis.normalizedURL || "",
          postFetch: {
            type: "byCollection",
            collectionId: analysis.target.collectionId,
            campaignId: analysis.campaignId || undefined,
            filters: {
              collection_id: analysis.target.collectionId
            }
          }
        };
        break;
      }
      case "product": {
        bootstrapData = {
          type: "product",
          targetURL: analysis.normalizedURL || "",
          productFetch: {
            type: "single",
            productId: analysis.target.productId
          }
        };
        break;
      }
      case "shop": {
        bootstrapData = {
          type: "product",
          targetURL: analysis.normalizedURL || "",
          productFetch: {
            type: "byShop",
            vanity: analysis.target.vanity,
            campaignId: analysis.campaignId || undefined
          }
        };
        break;
      }
    }

    console.debug("WebBrowserView: bootstrapData:", bootstrapData);

    this.#lastPageInfo = {
      url: analysis.normalizedURL || null,
      title: this.webContents.getTitle(),
      pageDescription: analysis.target?.description || "No target identified",
      cookie,
      cookieDescription: cookie || "No cookie found",
      tiers: analysis.tiers || null,
      bootstrapData
    };
    this.emitWebBrowserViewEvent("pageInfo", this.#lastPageInfo);
  }

  /**
   * Polls page content until analysis is complete. If that does not happen
   * (e.g. page data not found), settles with the best result obtained once
   * page content stops changing, or on timeout. Rejects only on abort.
   */
  #analyzePage(signal: AbortSignal, cookie: string) {
    return new Promise<PatreonPageAnalysis & { status: "complete" }>(
      (resolve, reject) => {
        let settled = false;
        let lastObtainedHTML: string | null = null;
        let unchangedPolls = 0;
        let bestResult: PatreonPageAnalysisResult | null = null;
        let pollTimer: NodeJS.Timeout | null = null;

        const __settle = (fn: () => void) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(deadlineTimer);
          if (pollTimer) {
            clearTimeout(pollTimer);
          }
          signal.removeEventListener("abort", __onAbort);
          fn();
        };
        const __onAbort = () => __settle(() => reject(createAbortError()));
        const __resolveWithBestResult = (reason: string) =>
          __settle(() => {
            console.debug(
              `WebBrowserView: page data incomplete (${reason}); using best result obtained`
            );
            resolve({
              status: "complete",
              ...(bestResult ?? EMPTY_ANALYSIS_RESULT)
            });
          });

        const deadlineTimer = setTimeout(
          () => __resolveWithBestResult("timeout"),
          ANALYZE_PAGE_TIMEOUT
        );
        signal.addEventListener("abort", __onAbort, { once: true });
        if (signal.aborted) {
          __onAbort();
          return;
        }

        const __poll = async () => {
          pollTimer = null;
          try {
            const html: string = await this.webContents.executeJavaScript(
              "document.body.innerHTML"
            );
            if (settled) {
              return;
            }
            if (html !== lastObtainedHTML) {
              lastObtainedHTML = html;
              unchangedPolls = 0;
              const an = await PatreonPageAnalyzer.analyze(
                html,
                signal,
                {
                  proxy: this.#proxy,
                  userAgent: WebBrowserView.#userAgent,
                  cookie
                },
                this.webContents.getURL()
              );
              if (settled) {
                return;
              }
              if (an.status === "complete") {
                __settle(() => resolve(an));
                return;
              }
              if (an.partial) {
                bestResult = an.partial;
              }
            } else if (++unchangedPolls >= ANALYZE_PAGE_MAX_UNCHANGED_POLLS) {
              __resolveWithBestResult("page content unchanged");
              return;
            }
          } catch (error: unknown) {
            if (settled) {
              return;
            }
            if (signal.aborted) {
              __onAbort();
              return;
            }
            // E.g. page navigated away while executing script. Keep polling
            // until abort / deadline.
            console.warn("WebBrowserView: error analyzing page:", error);
          }
          pollTimer = setTimeout(__poll, ANALYZE_PAGE_POLL_INTERVAL);
        };

        pollTimer = setTimeout(__poll, ANALYZE_PAGE_POLL_INTERVAL);
      }
    );
  }

  async #getCookie() {
    const cookies = (await this.webContents.session.cookies.get({})).filter(
      isPatreonCookie
    );
    return cookies
      .reduce<string[]>((result, c) => {
        result.push(`${c.name}=${c.value}`);
        return result;
      }, [])
      .join("; ");
  }

  /**
   * Page info is otherwise only emitted on navigation. Logging in through a
   * popup (e.g. "Continue with Google") or a background request can change
   * the session cookie without the page navigating, which would leave a
   * stale cookie in the editor.
   */
  #onCookieChanged = (_event: Electron.Event, cookie: Electron.Cookie) => {
    if (!isPatreonCookie(cookie)) {
      return;
    }
    if (this.#cookieChangeTimer) {
      clearTimeout(this.#cookieChangeTimer);
    }
    this.#cookieChangeTimer = setTimeout(() => {
      this.#cookieChangeTimer = null;
      void this.#emitUpdatedCookie();
    }, COOKIE_CHANGE_DEBOUNCE);
  };

  async #emitUpdatedCookie() {
    // If page analysis is in progress, it will emit the latest cookie when done.
    if (!this.#lastPageInfo || this.#analyzePageAbortController) {
      return;
    }
    try {
      const cookie = await this.#getCookie();
      if (
        !this.#lastPageInfo ||
        this.#analyzePageAbortController ||
        cookie === this.#lastPageInfo.cookie
      ) {
        return;
      }
      console.debug("WebBrowserView: Patreon cookies changed");
      this.#lastPageInfo = {
        ...this.#lastPageInfo,
        cookie,
        cookieDescription: cookie || "No cookie found"
      };
      this.emitWebBrowserViewEvent("pageInfo", this.#lastPageInfo);
    } catch (error: unknown) {
      console.error("WebBrowserView: failed to get updated cookie:", error);
    }
  }

  async destroy() {
    this.#analyzePageAbortController?.abort();
    this.#analyzePageAbortController = null;
    if (this.#cookieChangeTimer) {
      clearTimeout(this.#cookieChangeTimer);
      this.#cookieChangeTimer = null;
    }
    this.webContents.session.cookies.removeListener(
      "changed",
      this.#onCookieChanged
    );
    this.removeAllListeners();
    await this.#closeProxy();
    await this.webContents.session.closeAllConnections();
    this.webContents.close();
  }

  get proxy() {
    return this.#proxy;
  }

  emitWebBrowserViewEvent(
    event: "pageNavigated",
    info: WebBrowserPageNavigatedInfo
  ): boolean;
  emitWebBrowserViewEvent(event: "pageInfo", info: PageInfo): boolean;
  emitWebBrowserViewEvent(event: string, ...args: unknown[]) {
    return this.emit(event, ...args);
  }

  onWebBrowserViewEvent(
    event: "pageNavigated",
    listener: (info: WebBrowserPageNavigatedInfo) => void
  ): this;
  onWebBrowserViewEvent(
    event: "pageInfo",
    listener: (info: PageInfo) => void
  ): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onWebBrowserViewEvent(event: string, listener: (...args: any[]) => void) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return this.on(event as any, listener);
  }
}
