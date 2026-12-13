import type { Tier } from "./types/UIConfig";
import { PATREON_URL } from "./Constants";
import type { URLAnalysis } from "patreon-dl";
import { load as cheerioLoad } from "cheerio";
import PatreonDownloader from "patreon-dl";
import _ from 'lodash';

export interface AnalyzerRequestOptions {
  proxy?: {
    url: string;
    rejectUnauthorizedTLS: boolean;
  } | null;
  userAgent: string;
  cookie: string;
}

// "Custom domain" paths and rules not fully tested.
// Included possible combinations just in case any of
// them turns up.

const PAGE_PATHNAME_FORMATS = {
  postsByUser: [
    "/cw/[vanity]/[[...tab]]",
    "/[vanity]/[[...tab]]",
    "/c/[vanity]/[[...tab]]",
    "/cw/[vanity]/posts",
    "/[vanity]/posts",
    "/c/[vanity]/posts",
    // Custom domain
    "/cw/_customdomain/[[...tab]]",
    "/_customdomain/[[...tab]]",
    "/c/_customdomain/[[...tab]]",
    "/cw/_customdomain/posts",
    "/_customdomain/posts",
    "/c/_customdomain/posts"
  ],
  post: [
    "/posts/[postId]",
    "/[vanity]/posts/[postId]",
    "/c/[vanity]/posts/[postId]",
    "/cw/[vanity]/posts/[postId]",
    // Custom domain
    "/_customdomain/posts/[postId]"
  ],
  postsByCollection: [
    "/collection/[collectionId]",
    // Custom domain
    "/_customdomain/collection/[collectionId]"
  ],
  product: [
    "/[vanity]/shop/[productId]",
    // Custom domain
    "/_customdomain/shop/[productId]"
  ],
  shop: [
    "/[vanity]/shop",
    "/c/[vanity]/shop",
    "/cw/[vanity]/shop",
    // Custom domain
    "/_customdomain/shop",
    "/c/_customdomain/shop",
    "/cw/_customdomain/shop"
  ]
};

const NEXTJS_PATHNAME_REGEX = {
  postsByUser: [
    /\/cw\/(?:.+)\/posts(?:\?(.+)?)?$/,
    // Custom domain
    /\/_customdomain\/posts/
  ],
  shop: [
    /\/cw\/(?:.+)\/shop(?:\?(.+)?)?$/,
    // Custom domain
    /\/_customdomain\/shop/
  ],
  collection: [
    /\/collection\/(.+?)(?:\?(.+)?)?$/
  ]
};

type PageAnalysis = Pick<
  PatreonPageAnalysis & { status: "complete" },
  "normalizedURL" | "target"
>;

interface JSONWithPageBootstrap {
  props: {
    pageProps: {
      bootstrapEnvelope: {
        pageBootstrap: Record<string, unknown>;
      };
    };
  };
  page?: string;
  query?: {
    vanity?: string;
    u?: string;
    productId?: string; // {slug}-{id}
    postId?: string; // {slug}-{id}
    collectionId?: string; // {id}
  };
}

export interface PatreonPageAnalysisResult {
  normalizedURL: string | null;
  target: (URLAnalysis & { description: string }) | null;
  tiers: Tier[] | null;
  campaignId: string | null;
}

export type PatreonPageAnalysis =
  | ({
      status: "complete";
    } & PatreonPageAnalysisResult)
  | {
      status: "bootstrapNotFound";
      /**
       * Best result obtainable without page data (e.g. target derived from
       * the page URL). Callers should fall back to this if the page never
       * yields page data, instead of reporting nothing.
       */
      partial: PatreonPageAnalysisResult | null;
    };

const CREATOR_PATH_PREFIXES = ["c", "cw"];

export default class PatreonPageAnalyzer {
  static async isPatreonPage(html: string) {
    const $ = cheerioLoad(html);
    const scripts = $('script[type="application/ld+json"]').toArray();
    for (const script of scripts) {
      const scriptContent = $(script).html();
      if (scriptContent) {
        try {
          const json = JSON.parse(scriptContent);
          const matchContext = [
            "http://schema.org/",
            "https://schema.org/"
          ].includes(String(json["@context"]));
          const matchUrl =
            matchContext &&
            ["http://www.patreon.com", "https://www.patreon.com"].includes(
              String(json["url"])
            );
          if (
            json["@type"] === "Organization" &&
            json["name"] === "Patreon" &&
            matchUrl
          ) {
            return true;
          }
        } catch (_) {
          // Do nothing
        }
      }
    }
    return false;
  }

  /**
   * @param pageURL URL of the page that `html` was obtained from. Used to
   * derive the target when it cannot be obtained from page data.
   */
  static async analyze(
    html: string,
    signal: AbortSignal,
    requestOptions: AnalyzerRequestOptions,
    pageURL?: string
  ): Promise<PatreonPageAnalysis> {
    let an: PageAnalysis | null = null;
    let tiers: Tier[] | null = null;
    let campaignId: string | null = null;
    let bootstrapNotFound = false;
    const json = await this.#getJSONWithPageBootstrap(html);
    if (json) {
      const _an = (an = this.#analyzePage(json));
      tiers = this.#getTiers(json);
      // Obtain from bootstrap even if page format is not recognized
      campaignId =
        _an?.campaignId ?? this.#getCampaignIdFromPageBootstrap(json);
    } else {
      const isNextJSStreamingResponse = html.includes("self.__next_f.push");
      if (isNextJSStreamingResponse) {
        an = this.#analyzeNextJSStreamingResponse(html);
        try {
          const ct = await this.#getCampaignIdAndTiersFromStreamingResponse(
            html,
            signal,
            requestOptions
          );
          campaignId = ct?.campaignId ?? null;
          tiers = ct?.tiers ?? null;
        } catch (error) {
          if (!signal.aborted) {
            throw error;
          }
        }
        // Campaign ID is what the downloader needs most. Once we have it,
        // there is no point waiting for more (and repeatedly fetching tiers).
        bootstrapNotFound = !an && !tiers && !campaignId;
      } else {
        bootstrapNotFound = true;
      }
    }
    if (signal.aborted) {
      console.debug("PatreonPageAnalyzer: aborted");
      const abortError = new Error("Aborted");
      abortError.name = "AbortError";
      throw abortError;
    }
    if (!an?.target && pageURL) {
      // Page data does not identify the target. This is the case with
      // pages served by Patreon's Next.js App Router (e.g. `/cw/{vanity}`),
      // which lack `__NEXT_DATA__` and no longer embed `pathname`.
      const urlAnalysis = this.analyzeURL(pageURL, html);
      if (urlAnalysis) {
        console.debug(
          `PatreonPageAnalyzer: target obtained from page URL "${pageURL}":`,
          urlAnalysis.target?.description
        );
        an = urlAnalysis;
      }
    }
    const result: PatreonPageAnalysisResult = {
      normalizedURL: an?.normalizedURL || null,
      target: an?.target || null,
      tiers,
      campaignId
    };
    if (bootstrapNotFound) {
      return {
        status: "bootstrapNotFound",
        partial: result.target || tiers || campaignId ? result : null
      };
    }
    return {
      status: "complete",
      ...result
    };
  }

  /**
   * Identifies the download target from the page URL alone.
   *
   * Only URL formats that unambiguously identify a target are matched; e.g.
   * `/{vanity}` is not, since it is indistinguishable from Patreon's own
   * pages such as `/home`, whereas `/cw/{vanity}` and `/{vanity}/posts` are.
   *
   * @param html Page HTML. Used to look up the creator's vanity on custom
   * domains, where the URL does not contain it.
   */
  static analyzeURL(url: string, html?: string): PageAnalysis | null {
    let urlObj: URL;
    try {
      urlObj = new URL(url);
    } catch {
      return null;
    }
    if (urlObj.protocol !== "https:" && urlObj.protocol !== "http:") {
      return null;
    }
    const segments = urlObj.pathname
      .split("/")
      .filter((s) => s.length > 0)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      });
    const hostname = urlObj.hostname.toLowerCase();
    if (hostname === "patreon.com" || hostname === "www.patreon.com") {
      return this.#analyzePatreonURLPath(segments, urlObj.searchParams);
    }
    const vanity =
      html ? this.#getVanityFromNextJSStreamingResponse(html) : null;
    return this.#analyzeCustomDomainURLPath(segments, vanity);
  }

  static #analyzePatreonURLPath(
    segments: string[],
    searchParams: URLSearchParams
  ): PageAnalysis | null {
    // `/c/{vanity}/...` or `/cw/{vanity}/...`
    if (segments.length >= 2 && CREATOR_PATH_PREFIXES.includes(segments[0])) {
      const vanity = segments[1];
      const rest = segments.slice(2);
      if (rest.length === 2 && rest[0] === "posts") {
        return this.#createPostAnalysis(rest[1]);
      }
      if (rest.length === 2 && rest[0] === "shop") {
        return this.#createProductAnalysis(vanity, rest[1]);
      }
      if (rest.length === 1 && rest[0] === "shop") {
        return this.#createShopAnalysis(vanity);
      }
      if (rest.length <= 1) {
        // Creator home or one of its tabs (posts, about...). Same as
        // "/[vanity]/[[...tab]]" pages in #analyzePage().
        return this.#createPostsByVanityAnalysis(vanity);
      }
      return null;
    }
    if (segments.length === 2 && segments[0] === "posts") {
      return this.#createPostAnalysis(segments[1]);
    }
    if (
      segments.length === 2 &&
      segments[0] === "collection" &&
      /^\d+$/.test(segments[1])
    ) {
      return this.#createCollectionAnalysis(segments[1]);
    }
    if (
      segments[0] === "user" &&
      (segments.length === 1 ||
        (segments.length === 2 && segments[1] === "posts"))
    ) {
      const userId = searchParams.get("u")?.trim();
      return userId && /^\d+$/.test(userId) ?
          this.#createPostsByUserIdAnalysis(userId)
        : null;
    }
    if (segments.length === 3 && segments[1] === "posts") {
      // `/{vanity}/posts/{slug}-{postId}`
      return this.#createPostAnalysis(segments[2]);
    }
    if (segments.length === 2 && segments[1] === "posts") {
      return this.#createPostsByVanityAnalysis(segments[0]);
    }
    if (segments.length === 3 && segments[1] === "shop") {
      return this.#createProductAnalysis(segments[0], segments[2]);
    }
    if (segments.length === 2 && segments[1] === "shop") {
      return this.#createShopAnalysis(segments[0]);
    }
    return null;
  }

  static #analyzeCustomDomainURLPath(
    segments: string[],
    vanity: string | null
  ): PageAnalysis | null {
    if (segments.length === 2 && segments[0] === "posts") {
      return this.#createPostAnalysis(segments[1]);
    }
    if (
      segments.length === 2 &&
      segments[0] === "collection" &&
      /^\d+$/.test(segments[1])
    ) {
      return this.#createCollectionAnalysis(segments[1]);
    }
    if (!vanity) {
      return null;
    }
    if (
      segments.length === 0 ||
      (segments.length === 1 && segments[0] === "posts")
    ) {
      return this.#createPostsByVanityAnalysis(vanity);
    }
    if (segments.length === 1 && segments[0] === "shop") {
      return this.#createShopAnalysis(vanity);
    }
    if (segments.length === 2 && segments[0] === "shop") {
      return this.#createProductAnalysis(vanity, segments[1]);
    }
    return null;
  }

  static #createAnalysis(an: URLAnalysis, normalizedURL: string): PageAnalysis {
    return {
      normalizedURL,
      target: {
        ...an,
        description: this.#getTargetDesc(an)
      }
    };
  }

  static #createPostAnalysis(slugId: string) {
    const { slug, id } = this.#parseSlugId(slugId);
    if (!id) {
      return null;
    }
    return this.#createAnalysis(
      { type: "post", postId: id, slug: slug ?? undefined },
      `${PATREON_URL}/posts/${slugId}`
    );
  }

  static #createProductAnalysis(vanity: string, slugId: string) {
    const { slug, id } = this.#parseSlugId(slugId);
    if (!slug || !id) {
      return null;
    }
    return this.#createAnalysis(
      { type: "product", productId: id, slug },
      `${PATREON_URL}/${vanity}/shop/${slugId}`
    );
  }

  static #createShopAnalysis(vanity: string) {
    return this.#createAnalysis(
      { type: "shop", vanity },
      `${PATREON_URL}/${vanity}/shop`
    );
  }

  static #createCollectionAnalysis(collectionId: string) {
    return this.#createAnalysis(
      { type: "postsByCollection", collectionId },
      `${PATREON_URL}/collection/${collectionId}`
    );
  }

  static #createPostsByUserIdAnalysis(userId: string) {
    return this.#createAnalysis(
      { type: "postsByUserId", userId },
      `${PATREON_URL}/user/posts?u=${userId}`
    );
  }

  static #createPostsByVanityAnalysis(vanity: string) {
    // Creators without a custom vanity get `u{userId}` in its place
    // (e.g. `/c/u12345678`). `patreon-dl` cannot resolve these as vanities,
    // so target them by user ID instead.
    const userIdMatch = /^u(\d{5,})$/.exec(vanity);
    if (userIdMatch) {
      return this.#createPostsByUserIdAnalysis(userIdMatch[1]);
    }
    return this.#createAnalysis(
      { type: "postsByUser", vanity },
      `${PATREON_URL}/${vanity}/posts`
    );
  }

  static #parseSlugId(s: string) {
    // Check if ID only - no slug
    if (/^\d+$/.test(s)) {
      return {
        slug: null,
        id: s
      };
    }
    const match = /(.+)-(\d+)$/.exec(s);
    if (match?.length === 3) {
      return {
        slug: match[1],
        id: match[2]
      };
    }
    return { slug: null, id: null };
  }

  static async #getJSONWithPageBootstrap(
    html: string
  ): Promise<JSONWithPageBootstrap | null> {
    const $ = cheerioLoad(html);
    const scripts = $('script[id="__NEXT_DATA__"]').toArray();
    for (const scriptEl of scripts) {
      const script = $(scriptEl);
      if (script.attr("type") === "application/json") {
        try {
          const json = JSON.parse(script.text());
          const bs = json?.props?.pageProps?.bootstrapEnvelope?.pageBootstrap;
          if (bs && typeof bs === "object") {
            return json;
          }
        } catch (_error: unknown) {
          // Do nothing
        }
      }
    }
    return null;
  }

  static #analyzePage(
    json: JSONWithPageBootstrap
  ): (PageAnalysis & { campaignId: string | null }) | null {
    /**
     * Perform our own analysis based on pageBootStrap,
     * This gives more accurate result than patreon-dl's URLHelper.analyzeURL().
     * Unfortunately, we can't perform the same analysis in patreon-dl
     * because we don't have a browser there to capture pageBootstrap, and
     * using fetch() to grab contents from URL will in most cases return
     * a "Loading" page where code is then executed to provide the actual content,
     * or otherwise a Google captcha challenge triggered by bot detection.
     */
    const page = json.page;
    console.debug('PatreonPageAnalyzer: "page" value in bootstrap:', page);
    console.debug(
      'PatreonPageAnalyzer: "query" value in bootstrap:',
      json.query
    );
    if (!page || typeof page !== "string") {
      return null;
    }

    const {
      vanity,
      u: userId,
      postId,
      collectionId,
      productId
    } = json.query && typeof json.query === "object" ? json.query : {};

    const campaignId = this.#getCampaignIdFromPageBootstrap(json);
    console.debug(
      'PatreonPageAnalyzer: "campaign_id" value in bootstrap:',
      campaignId
    );

    const __parseSlugId = (s: string) => this.#parseSlugId(s);

    if (
      PAGE_PATHNAME_FORMATS.postsByUser.includes(page) &&
      typeof userId === "string"
    ) {
      const an: URLAnalysis = {
        type: "postsByUserId",
        userId
      };
      return {
        normalizedURL: `${PATREON_URL}/user/posts?u=${userId}`,
        target: {
          ...an,
          description: this.#getTargetDesc(an)
        },
        campaignId
      };
    }
    if (
      PAGE_PATHNAME_FORMATS.postsByUser.includes(page) &&
      typeof vanity === "string"
    ) {
      const an: URLAnalysis = {
        type: "postsByUser",
        vanity
      };
      return {
        normalizedURL: `${PATREON_URL}/${vanity}/posts`,
        target: {
          ...an,
          description: this.#getTargetDesc(an)
        },
        campaignId
      };
    }
    if (
      PAGE_PATHNAME_FORMATS.post.includes(page) &&
      typeof postId === "string"
    ) {
      const { slug, id } = __parseSlugId(postId);
      if (id) {
        const an: URLAnalysis = {
          type: "post",
          postId: id,
          slug: slug ?? undefined
        };
        return {
          normalizedURL: `${PATREON_URL}/posts/${postId}`,
          target: {
            ...an,
            description: this.#getTargetDesc(an)
          },
          campaignId
        };
      }
      return null;
    }
    if (
      PAGE_PATHNAME_FORMATS.postsByCollection.includes(page) &&
      typeof collectionId === "string"
    ) {
      const an: URLAnalysis = {
        type: "postsByCollection",
        collectionId
      };
      return {
        normalizedURL: `${PATREON_URL}/collection/${collectionId}`,
        target: {
          ...an,
          description: this.#getTargetDesc(an)
        },
        campaignId
      };
    }
    if (
      PAGE_PATHNAME_FORMATS.product.includes(page) &&
      typeof vanity === "string" &&
      typeof productId === "string"
    ) {
      const { slug, id } = __parseSlugId(productId);
      if (slug && id) {
        const an: URLAnalysis = {
          type: "product",
          productId: id,
          slug
        };
        return {
          normalizedURL: `${PATREON_URL}/${vanity}/shop/${productId}`,
          target: {
            ...an,
            description: this.#getTargetDesc(an)
          },
          campaignId
        };
      }
      return null;
    }
    if (
      PAGE_PATHNAME_FORMATS.shop.includes(page) &&
      typeof vanity === "string"
    ) {
      const an: URLAnalysis = {
        type: "shop",
        vanity
      };
      return {
        normalizedURL: `${PATREON_URL}/${vanity}/shop`,
        target: {
          ...an,
          description: this.#getTargetDesc(an)
        },
        campaignId
      };
    }
    return null;
  }

  static #getCampaignIdFromPageBootstrap(
    json: JSONWithPageBootstrap
  ): string | null {
    return _.get(
      json,
      "props.pageProps.bootstrapEnvelope.pageBootstrap.campaign.data.id",
      null
    );
  }

  static #getVanityFromNextJSStreamingResponse(html: string) {
    const vanityRegex =
      /\\(?:\\?)"vanity\\(?:\\?)":\\(?:\\?)"(.+?)\\(?:\\?)"/gm;
    const vanityMatch = vanityRegex.exec(html);
    return (vanityMatch && vanityMatch[1]) || null;
  }

  static #analyzeNextJSStreamingResponse(html: string): PageAnalysis | null {
    const vanity = this.#getVanityFromNextJSStreamingResponse(html);
    console.debug(
      'PatreonPageAnalyzer: "vanity" value in Next.js streaming response:',
      vanity
    );

    const pathnameRegex = /\\"pathname\\":\\"(.+?)\\"/gm;
    const pathnameMatch = pathnameRegex.exec(html);
    const pathname = pathnameMatch && pathnameMatch[1];
    console.debug(
      'PatreonPageAnalyzer: "pathname" value in Next.js streaming response:',
      pathname
    );
    if (!pathname) {
      return null;
    }

    if (
      NEXTJS_PATHNAME_REGEX.postsByUser.some((regex) => regex.test(pathname)) &&
      vanity
    ) {
      const an: URLAnalysis = {
        type: "postsByUser",
        vanity
      };
      return {
        normalizedURL: `${PATREON_URL}/${vanity}/posts`,
        target: {
          ...an,
          description: this.#getTargetDesc(an)
        }
      };
    }
    if (
      NEXTJS_PATHNAME_REGEX.shop.some((regex) => regex.test(pathname)) &&
      vanity
    ) {
      const an: URLAnalysis = {
        type: "shop",
        vanity
      };
      return {
        normalizedURL: `${PATREON_URL}/${vanity}/shop`,
        target: {
          ...an,
          description: this.#getTargetDesc(an)
        }
      };
    }
    // Collection
    const collectionId = (() => {
      for (const regex of NEXTJS_PATHNAME_REGEX.collection) {
        const m = regex.exec(pathname);
        if (m && m[1]) {
          return m[1];
        }
      }
      return null;
    })();
    if (collectionId) {
      const an: URLAnalysis = {
        type: 'postsByCollection',
        collectionId
      };
      return {
        normalizedURL: `${PATREON_URL}/collection/${collectionId}`,
        target: {
          ...an,
          description: this.#getTargetDesc(an)
        }
      };
    }
    return null;
  }

  static async #getCampaignIdAndTiersFromStreamingResponse(
    html: string,
    signal: AbortSignal,
    requestOptions: AnalyzerRequestOptions
  ) {
    const campaignIdRegex =
      /campaign_id\\(?:\\?)",\\(?:\\?)"unit_id\\(?:\\?)":\\(?:\\?)"(.+?)\\(?:\\?)"/gm;
    const campaignIdMatch = campaignIdRegex.exec(html);
    const campaignId = campaignIdMatch && campaignIdMatch[1];
    if (!campaignId) {
      console.warn(
        'PatreonPageAnalyzer: "campaign_id" not found in Next.js streaming response'
      );
      return null;
    }
    console.debug(
      'PatreonPageAnalyzer: "campaign_id" value in Next.js streaming response:',
      campaignId
    );
    let campaign;
    try {
      campaign = await PatreonDownloader.getCampaign({ campaignId }, signal, {
        cookie: requestOptions.cookie,
        request: {
          proxy: requestOptions.proxy,
          userAgent: requestOptions.userAgent
        }
      });
    } catch (error: unknown) {
      if (signal.aborted) {
        throw error;
      }
      // E.g. request blocked by Cloudflare. Tiers are optional; the campaign
      // ID alone is still useful, so don't fail the whole analysis.
      console.warn(
        `PatreonPageAnalyzer: failed to fetch campaign #${campaignId} (tiers will not be available):`,
        error
      );
      return {
        tiers: null,
        campaignId
      };
    }
    if (campaign) {
      const __parseTierTitle = (id: string, value: string | null) =>
        value || (id === "-1" ? "Public" : `Tier #${id}`);
      const tiers = campaign?.rewards.map<Tier>((reward) => ({
        id: reward.id,
        title: __parseTierTitle(reward.id, reward.title)
      }));
      return {
        tiers,
        campaignId
      };
    }
    return {
      tiers: null,
      campaignId
    };
  }

  static #getTargetDesc(target: URLAnalysis) {
    switch (target.type) {
      case "post":
        return `Post #${target.postId}`;
      case "postsByCollection":
        return `Posts in collection #${target.collectionId}`;
      case "postsByUser":
        return `Posts by user "${target.vanity}"`;
      case "postsByUserId":
        return `Posts by user #${target.userId}`;
      case "product":
        return `Product #${target.productId}`;
      case "shop":
        return `Shop of user "${target.vanity}"`;
      default:
        return "";
    }
  }

  static #getTiersFromPageBootstrap(bs: object) {
    const campaign = Reflect.get(bs, "campaign");
    const rewards = campaign?.data?.relationships?.rewards?.data;
    const included = campaign?.included;
    if (!Array.isArray(rewards) || !Array.isArray(included)) {
      return undefined;
    }

    const ids = rewards.reduce<string[]>((result, value) => {
      if (
        value &&
        typeof value === "object" &&
        Reflect.get(value, "type") === "reward"
      ) {
        const id = Reflect.get(value, "id");
        if (id !== undefined && id !== null) {
          result.push(String(id));
        }
      }
      return result;
    }, []);

    const __parseTierTitle = (id: string, value: string | null) =>
      value || (id === "-1" ? "Public" : `Tier #${id}`);

    const tiers = ids.reduce<Tier[]>((result, id) => {
      included.forEach((inc) => {
        const incId =
          typeof inc === "object" && Reflect.has(inc, "id") ?
            String(inc.id)
          : null;
        if (incId === id && Reflect.get(inc, "type") === "reward") {
          const attr = Reflect.get(inc, "attributes");
          if (typeof attr === "object") {
            const title = __parseTierTitle(id, Reflect.get(attr, "title"));
            result.push({
              id,
              title
            });
          }
        }
      });
      return result;
    }, []);
    return tiers.length > 0 ? tiers : undefined;
  }

  static #getTiers(json: JSONWithPageBootstrap | null) {
    if (json) {
      return (
        this.#getTiersFromPageBootstrap(
          json.props.pageProps.bootstrapEnvelope.pageBootstrap
        ) || null
      );
    }
    return null;
  }
}
