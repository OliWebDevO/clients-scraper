/**
 * Website Technical Analyzer
 * Analyzes websites without AI - pure HTML/HTTP analysis
 * Returns a "needs redesign" score (higher = more likely to need a new website)
 */

import * as cheerio from "cheerio";
import { isAllowedUrl, resolvesToPublicIp } from "@/lib/job-description-scraper";

export interface WebsiteAnalysis {
  url: string;
  score: number; // 0-100, higher = worse site = better prospect
  checks: {
    hasHttps: boolean;
    hasViewport: boolean;
    hasMobileOptimization: boolean;
    copyrightYear: number | null;
    hasDeprecatedTags: boolean;
    hasModernMeta: boolean;
    loadTimeMs: number | null;
    hasInlineStyles: boolean;
    hasFavicon: boolean;
    hasAccessibility: boolean;
  };
  issues: string[];
  emails: string[]; // contact addresses found on the homepage or contact page
  placeholder: boolean; // parked domain, hosting default page or "coming soon": no real site yet
  underConstruction: boolean; // a real "en construction / coming soon" page: a site is being built by someone else
  unreadable: boolean; // almost empty page that may be a real site (JavaScript, moved elsewhere): in doubt
  dutchOnly: boolean; // <html lang="nl"> and no link to a French version
}

const EMAIL_REGEX = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
// Addresses that are never the business' own inbox
const IGNORED_EMAIL = /\.(png|jpe?g|gif|svg|webp)$|@(sentry|wixpress|example|domain|email|yourdomain|sentry-next)\.|^(noreply|no-reply|donotreply)@/i;

/** Decode a Cloudflare-protected address (data-cfemail hex string) */
function decodeCfEmail(hex: string): string {
  const key = parseInt(hex.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return out;
}

// Text like "contact@shop.comrue Haute 5" glues the next word to the TLD: cut it back to a known TLD
const KNOWN_TLDS = ["be", "com", "fr", "net", "org", "eu", "nl", "lu", "de", "ch", "uk", "io", "co", "info", "biz", "brussels", "vlaanderen", "wallonie", "shop", "studio", "art", "me", "pro", "email", "online", "store", "site", "app", "dev", "us", "es", "it", "pt", "ma"];

function fixGluedTld(email: string): string | null {
  const tld = email.slice(email.lastIndexOf(".") + 1);
  if (KNOWN_TLDS.includes(tld)) return email;
  const prefix = KNOWN_TLDS.filter((t) => tld.startsWith(t)).sort((a, b) => b.length - a.length)[0];
  return prefix ? email.slice(0, email.length - tld.length + prefix.length) : null;
}

function extractEmails($: cheerio.CheerioAPI, html: string): string[] {
  const found = new Set<string>();
  $('a[href^="mailto:"]').each((_, el) => {
    const addr = decodeURIComponent(($(el).attr("href") || "").slice(7).split("?")[0]).trim();
    if (addr) found.add(addr);
  });
  $("[data-cfemail]").each((_, el) => {
    const hex = $(el).attr("data-cfemail");
    if (hex) found.add(decodeCfEmail(hex));
  });
  for (const match of $("body").text().match(EMAIL_REGEX) || []) found.add(match);
  for (const match of html.match(EMAIL_REGEX) || []) found.add(match);
  return [...found]
    // "Tél. 02.245.42.55evere@idealcenter.be": a phone number glued to the address by the page text
    .map((e) => e.replace(/^[\d.\/+\s-]{8,}(?=[a-z])/i, ""))
    .map((e) => fixGluedTld(e.toLowerCase().replace(/[.,;:]+$/, "")))
    .filter((e): e is string => !!e)
    .filter((e) => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e) && !IGNORED_EMAIL.test(e))
    .slice(0, 5);
}

const DEPRECATED_TAGS = [
  "font",
  "center",
  "marquee",
  "blink",
  "frame",
  "frameset",
  "applet",
  "basefont",
  "big",
  "strike",
  "tt",
];

// An honest checker name: hosts' bot filters answer 403 to an outdated "Chrome/120" (the site then looked unreachable)
const USER_AGENT = "Mozilla/5.0 (compatible; SiteCheck/1.0)";

export async function analyzeWebsite(url: string): Promise<WebsiteAnalysis | null> {
  const issues: string[] = [];
  const checks: WebsiteAnalysis["checks"] = {
    hasHttps: false,
    hasViewport: false,
    hasMobileOptimization: false,
    copyrightYear: null,
    hasDeprecatedTags: false,
    hasModernMeta: false,
    loadTimeMs: null,
    hasInlineStyles: false,
    hasFavicon: false,
    hasAccessibility: false,
  };
  let emails: string[] = [];

  try {
    // Normalize URL
    let normalizedUrl = url.trim();
    if (!normalizedUrl.startsWith("http://") && !normalizedUrl.startsWith("https://")) {
      normalizedUrl = "https://" + normalizedUrl;
    }

    // SSRF protection: block private/internal URLs
    if (!isAllowedUrl(normalizedUrl)) {
      console.warn(`Blocked SSRF attempt for URL: ${normalizedUrl}`);
      return null;
    }

    // Fetch the page with timeout and manual redirect handling
    let startTime = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const MAX_REDIRECTS = 3;

    let response: Response;
    const fetchUrl = normalizedUrl;

    async function fetchWithSafeRedirects(
      url: string,
      options: RequestInit
    ): Promise<Response> {
      let currentUrl = url;
      for (let i = 0; i <= MAX_REDIRECTS; i++) {
        if (!(await resolvesToPublicIp(currentUrl))) {
          throw new Error("URL resolves to a private address");
        }
        const res = await fetch(currentUrl, { ...options, redirect: "manual" });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          if (!location) {
            throw new Error(`Redirect with no Location header from ${currentUrl}`);
          }
          const redirectUrl = new URL(location, currentUrl).toString();
          if (!isAllowedUrl(redirectUrl)) {
            throw new Error("Redirect to disallowed URL blocked");
          }
          currentUrl = redirectUrl;
          continue;
        }
        return res;
      }
      throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`);
    }

    try {
      response = await fetchWithSafeRedirects(fetchUrl, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "fr-BE,fr;q=0.9,en;q=0.8",
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);
    } catch {
      clearTimeout(timeout);
      // Try HTTP if HTTPS fails
      if (normalizedUrl.startsWith("https://")) {
        const httpUrl = normalizedUrl.replace("https://", "http://");
        try {
          // The failed HTTPS attempt doesn't count in the load time
          startTime = Date.now();
          response = await fetchWithSafeRedirects(httpUrl, {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(8000),
          });
          // HTTPS is judged below on the page actually served: http://www.site.be often redirects to https://site.be
          normalizedUrl = httpUrl;
        } catch {
          return null;
        }
      } else {
        return null;
      }
    }

    checks.loadTimeMs = Date.now() - startTime;

    if (!response.ok) {
      return null;
    }

    // HTTPS: judged on the page actually served (http://site.be usually redirects to https://)
    const servedUrl = response.url || normalizedUrl;
    checks.hasHttps = servedUrl.startsWith("https://");
    if (!checks.hasHttps) {
      // Served over http (old link, no forced redirect) but HTTPS may well work: never claim it's missing
      const secureUrl = servedUrl.replace(/^http:/, "https:");
      checks.hasHttps = await fetchWithSafeRedirects(secureUrl, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(8000),
      }).then((res) => res.ok, () => false);
    }
    if (!checks.hasHttps && !issues.some((i) => /https/i.test(i))) {
      issues.push("Pas de HTTPS - site non sécurisé");
    }

    const html = await response.text();
    const $ = cheerio.load(html);
    const visibleText = $("body").clone().find("script, style, noscript").remove().end().text().replace(/\s+/g, " ").trim();
    // The page a host shows by itself once a domain is bought (it often says "en construction" too):
    // domain bought, nobody building. Any other "coming soon" page: a project in progress elsewhere.
    const hostDefault =
      /\b(domain (?:is )?(?:for sale|parked)|parked (?:free|domain)|parkpage|this domain|ce domaine|domain name has been|nom de domaine|default (?:web )?page|welcome to nginx|it works!|easyhost|combell|hosted by one\.com|powered by one\.com|build your dream website|hostinger|ovhcloud|gandi|synology web station)|prochainement disponible\s+[\w.-]+\.[a-z]{2,}|^[\w.-]+\.[a-z]{2,} en construction\. veuillez revenir un peu plus tard|bienvenue sur [\w.-]+\.[a-z]{2,}\b.{0,80}actuellement en construction|besoin d'assistance ou d'informations|^index of \//i.test(
        visibleText
      );
    // The keywords only count on a short page: a real site may announce "Season 2027 coming soon"
    const announcedPlaceholder =
      visibleText.length < 1500 &&
      /\b(domain (?:is )?(?:for sale|parked)|parked (?:free|domain)|coming soon|under construction|en construction|bientôt (?:disponible|en ligne)|site en cours de|binnenkort|this domain|ce domaine|default (?:web )?page|welcome to nginx|it works!|domain name has been|nom de domaine|parkpage|easyhost|combell|one\.com|hostinger|ovhcloud|gandi)/i.test(visibleText);
    // An almost empty page may still be a real site: built in JavaScript, moved to another domain
    // ("Timesty est devenu Tanto"), or linking to one. Then we can't tell: never email about it.
    const bareHost = (u: string) => new URL(u).hostname.replace(/^www\./, "");
    const ownHost = bareHost(normalizedUrl);
    const elsewhere =
      bareHost(response.url || normalizedUrl) !== ownHost ||
      $("a[href^='http']").toArray().some((a) => {
        try {
          return bareHost($(a).attr("href")!) !== ownHost;
        } catch {
          return false;
        }
      });
    const unreadable = visibleText.length < 200 && !announcedPlaceholder && (elsewhere || $("script[src]").length > 0);
    const placeholder = announcedPlaceholder || (visibleText.length < 200 && !unreadable);
    const underConstruction =
      placeholder &&
      !hostDefault &&
      /coming soon|under construction|en construction|bientôt (?:disponible|en ligne)|site en cours de|binnenkort|nouveau site|new website|launching soon/i.test(visibleText);
    // Site in Dutch with no French version: we only write in French
    const dutchOnly =
      /^nl\b/i.test($("html").attr("lang") || "") &&
      $('[hreflang^="fr"], a[href*="/fr/"], a[href$="/fr"]').length === 0;

    // Contact emails: homepage first, then the contact page
    emails = extractEmails($, html);
    if (emails.length === 0) {
      const contactHref = $("a")
        .filter((_, el) => /contact/i.test($(el).attr("href") || "") || /^\s*contact/i.test($(el).text()))
        .first()
        .attr("href");
      if (contactHref) {
        try {
          const contactUrl = new URL(contactHref, normalizedUrl).toString();
          if (new URL(contactUrl).hostname === new URL(normalizedUrl).hostname && isAllowedUrl(contactUrl)) {
            const contactRes = await fetchWithSafeRedirects(contactUrl, {
              headers: { "User-Agent": USER_AGENT },
              signal: AbortSignal.timeout(6000),
            });
            if (contactRes.ok) {
              const contactHtml = await contactRes.text();
              emails = extractEmails(cheerio.load(contactHtml), contactHtml);
            }
          }
        } catch {
          // contact page unreachable — not a reason to fail the analysis
        }
      }
    }

    // Check viewport meta tag (responsive/mobile)
    const viewportMeta = $('meta[name="viewport"]').attr("content");
    checks.hasViewport = !!viewportMeta;
    if (!checks.hasViewport) {
      issues.push("Pas de viewport - non adapté mobile");
    }

    // Check for mobile optimization indicators
    const hasMobileMediaQueries =
      html.includes("@media") && (html.includes("max-width") || html.includes("min-width"));
    const hasResponsiveImages = $("img[srcset], picture source").length > 0;
    const hasFlexOrGrid =
      html.includes("display:flex") ||
      html.includes("display: flex") ||
      html.includes("display:grid") ||
      html.includes("display: grid") ||
      html.includes("flexbox");
    const hasBootstrap = html.includes("bootstrap") || $('[class*="col-"]').length > 0;
    const hasTailwind = html.includes("tailwind") || $('[class*="sm:"], [class*="md:"], [class*="lg:"]').length > 0;

    // The responsive CSS usually sits in external stylesheets we don't read: a device-width viewport is trusted
    const deviceWidth = /width\s*=\s*device-width/i.test(viewportMeta || "");
    checks.hasMobileOptimization =
      checks.hasViewport &&
      (deviceWidth || hasMobileMediaQueries || hasResponsiveImages || hasFlexOrGrid || hasBootstrap || hasTailwind);

    if (!checks.hasMobileOptimization && checks.hasViewport) {
      issues.push("Optimisation mobile limitée");
    } else if (!checks.hasViewport) {
      issues.push("Probablement pas responsive");
    }

    // Check for deprecated HTML tags
    for (const tag of DEPRECATED_TAGS) {
      if ($(tag).length > 0) {
        checks.hasDeprecatedTags = true;
        issues.push(`Utilise balise obsolète <${tag}>`);
        break;
      }
    }

    // Check for tables used for layout
    const tables = $("table");
    let tablesForLayout = 0;
    tables.each((_, el) => {
      const table = $(el);
      if (!table.find("th").length && !table.attr("role")) {
        tablesForLayout++;
      }
    });
    if (tablesForLayout > 2) {
      issues.push("Utilise des tables pour la mise en page");
      checks.hasDeprecatedTags = true;
    }

    // Check modern meta tags
    const hasOgTags = $('meta[property^="og:"]').length > 0;
    const hasTwitterCards = $('meta[name^="twitter:"]').length > 0;
    const hasDescription = $('meta[name="description"]').attr("content");
    checks.hasModernMeta = hasOgTags || hasTwitterCards || !!hasDescription;
    if (!checks.hasModernMeta) {
      issues.push("Pas de meta tags modernes (SEO faible)");
    }

    // Check copyright year in footer
    const bodyText = $("body").text();
    const copyrightMatch = bodyText.match(/©\s*(\d{4})|copyright\s*(\d{4})/i);
    if (copyrightMatch) {
      checks.copyrightYear = parseInt(copyrightMatch[1] || copyrightMatch[2]);
      const currentYear = new Date().getFullYear();
      if (checks.copyrightYear < currentYear - 2) {
        issues.push(`Copyright obsolète (${checks.copyrightYear})`);
      }
    }

    // Check for excessive inline styles
    const elementsWithInlineStyles = $("[style]").length;
    const totalElements = $("*").length;
    checks.hasInlineStyles = totalElements > 0 && elementsWithInlineStyles / totalElements > 0.15;
    if (checks.hasInlineStyles) {
      issues.push("Trop de styles inline (code de mauvaise qualité)");
    }

    // Check favicon
    checks.hasFavicon =
      $('link[rel="icon"]').length > 0 ||
      $('link[rel="shortcut icon"]').length > 0 ||
      $('link[rel="apple-touch-icon"]').length > 0;
    if (!checks.hasFavicon) {
      issues.push("Pas de favicon");
    }

    // Check basic accessibility
    const imagesWithAlt = $("img[alt]").length;
    const totalImages = $("img").length;
    const hasAriaLabels = $("[aria-label], [aria-labelledby], [role]").length > 0;
    checks.hasAccessibility = hasAriaLabels || (totalImages > 0 && imagesWithAlt / totalImages > 0.5);
    if (!checks.hasAccessibility && totalImages > 3) {
      issues.push("Accessibilité faible (alt manquants)");
    }

    // Check load time
    if (checks.loadTimeMs && checks.loadTimeMs > 5000) {
      issues.push(`Temps de chargement lent (${Math.round(checks.loadTimeMs / 1000)}s)`);
    }

    // Calculate score
    const score = calculateScore(checks);

    return {
      url: normalizedUrl,
      score,
      checks,
      issues,
      emails,
      placeholder,
      underConstruction,
      unreadable,
      dutchOnly,
    };
  } catch (error) {
    console.error(`Erreur analyse ${url}:`, error);
    return null;
  }
}

/** Prefer an address on the website's own domain (info@salon.be over a webdesigner's gmail) */
// Free mailboxes: a small business' own address (info.salon@gmail.com) is often one of these
const FREE_MAILBOX_DOMAIN = /^(gmail|googlemail|hotmail|outlook|live|msn|yahoo|icloud|me|aol|gmx|proton|protonmail|skynet|telenet|proximus|scarlet|voo|orange)\./i;

/**
 * The business' own address: on the site's domain (or the same name with another extension), else a free mailbox.
 * Never another company's domain found on the site (the web agency's "sholby@sholby.net", a partner, a platform).
 */
export function pickEmail(emails: string[], websiteUrl: string): string | null {
  if (!emails.length) return null;
  let host = "";
  try {
    host = new URL(websiteUrl).hostname.replace(/^www\./, "");
  } catch {
    // no usable site address: only a free mailbox can be trusted
  }
  const domainOf = (e: string) => e.split("@")[1] ?? "";
  const nameOf = (d: string) => d.split(".").slice(-2)[0];
  return (
    (host && emails.find((e) => domainOf(e) === host)) ||
    (host && emails.find((e) => nameOf(domainOf(e)) === nameOf(host))) ||
    emails.find((e) => FREE_MAILBOX_DOMAIN.test(domainOf(e))) ||
    null
  );
}

function calculateScore(checks: WebsiteAnalysis["checks"]): number {
  let score = 0;

  // HTTPS (important)
  if (!checks.hasHttps) score += 20;

  // Mobile/Responsive (very important for your business)
  if (!checks.hasViewport) score += 25;
  else if (!checks.hasMobileOptimization) score += 15;

  // Deprecated tags
  if (checks.hasDeprecatedTags) score += 15;

  // Modern meta tags
  if (!checks.hasModernMeta) score += 10;

  // Copyright year
  if (checks.copyrightYear) {
    const yearsOld = new Date().getFullYear() - checks.copyrightYear;
    if (yearsOld >= 5) score += 15;
    else if (yearsOld >= 3) score += 10;
    else if (yearsOld >= 2) score += 5;
  }

  // Inline styles
  if (checks.hasInlineStyles) score += 5;

  // No favicon
  if (!checks.hasFavicon) score += 5;

  // Poor accessibility
  if (!checks.hasAccessibility) score += 5;

  // Slow load time
  if (checks.loadTimeMs) {
    if (checks.loadTimeMs > 8000) score += 10;
    else if (checks.loadTimeMs > 5000) score += 5;
  }

  return Math.min(100, score);
}

/**
 * Analyze multiple websites in parallel with rate limiting
 */
export async function analyzeWebsites(
  urls: (string | null | undefined)[],
  concurrency: number = 5
): Promise<Map<string, WebsiteAnalysis | null>> {
  const results = new Map<string, WebsiteAnalysis | null>();
  const validUrls = urls.filter((url): url is string => !!url);

  for (let i = 0; i < validUrls.length; i += concurrency) {
    const batch = validUrls.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(async (url) => {
        const analysis = await analyzeWebsite(url);
        return { url, analysis };
      })
    );

    for (const { url, analysis } of batchResults) {
      results.set(url, analysis);
    }

    // Small delay between batches
    if (i + concurrency < validUrls.length) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  return results;
}
