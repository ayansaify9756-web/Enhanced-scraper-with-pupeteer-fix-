
import express from "express";
import fetch from "node-fetch";
import puppeteer from "puppeteer";

const app = express();
app.use(express.json());

// Configs
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
const PORT = process.env.PORT || 8080;

// Puppeteer launch options
const LAUNCH_OPTS = {
  headless: "new",
  args: [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-zygote",
    "--single-process",
    "--incognito"
  ],
  executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
  timeout: 60000
};

// Scrape website
const scrapeWebsite = async (url) => {
  if (!url) return {};
  let browser;
  try {
    browser = await puppeteer.launch(LAUNCH_OPTS);
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "networkidle2", timeout: 60000 });
    const data = await page.evaluate(() => {
      const emailRegex = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[A-Za-z]{2,})/gi;
      const socials = [
        "facebook.com", "instagram.com", "twitter.com", "x.com",
        "linkedin.com", "youtube.com", "t.me", "wa.me", "pinterest.com"
      ];
      const text = document.body.innerText || "";
      const emails = Array.from(new Set((text.match(emailRegex) || []).map(e => e.trim())));
      const links = Array.from(document.querySelectorAll("a[href]"))
        .map(a => a.href)
        .filter(href => socials.some(s => href.includes(s)));
      const social_links = Array.from(new Set(links));
      return { emails, social_links };
    });
    return { website_emails: data.emails || [], website_social_links: data.social_links || [] };
  } catch (e) {
    return { website_error: e.message };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
};

// Scrape Maps sidebar
const scrapeMapsSidebar = async (mapsUrl) => {
  if (!mapsUrl) return {};
  let browser;
  try {
    browser = await puppeteer.launch(LAUNCH_OPTS);
    const page = await browser.newPage();
    await page.goto(mapsUrl, { waitUntil: "networkidle2", timeout: 60000 });
    await page.waitForTimeout(2500);
    const result = await page.evaluate(() => {
      const out = { from_the_business: null, maps_social_links: [], extra_links: [] };
      const candidates = [
        '[data-attrid*="business_descriptions"]',
        '[data-attrid*="kc:/local:business_descriptions"]',
        'div[aria-label*="From the business"]'
      ];
      let descNode = null;
      for (const sel of candidates) {
        const node = document.querySelector(sel);
        if (node && (node.innerText || "").trim().length > 10) { descNode = node; break; }
      }
      if (descNode) out.from_the_business = (descNode.innerText || "").trim();
      const socialDomains = ["facebook.com", "instagram.com", "linkedin.com", "twitter.com", "x.com", "youtube.com"];
      const anchors = Array.from(document.querySelectorAll("a[href]"));
      const social = anchors.map(a => a.href).filter(href => socialDomains.some(domain => href.includes(domain)));
      out.maps_social_links = Array.from(new Set(social));
      const extra = anchors.map(a => a.href)
        .filter(href => href.startsWith("http") && !href.includes("/maps/") && !href.includes("google.com"))
        .slice(0, 20);
      out.extra_links = Array.from(new Set(extra));
      return out;
    });
    return result;
  } catch (e) {
    return { maps_error: e.message };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
};

// Merge enrichment
const buildEnrichment = async ({ website, mapsUrl }) => {
  const [site, maps] = await Promise.all([scrapeWebsite(website), scrapeMapsSidebar(mapsUrl)]);
  const enrichment = {
    from_the_business: maps.from_the_business || null,
    emails: Array.from(new Set([...(site.website_emails || [])])),
    social_media: Array.from(new Set([...(site.website_social_links || []), ...(maps.maps_social_links || [])])),
    extra_links: maps.extra_links || [],
    errors: []
  };
  if (site.website_error) enrichment.errors.push({ source: "website", message: site.website_error });
  if (maps.maps_error) enrichment.errors.push({ source: "maps", message: maps.maps_error });
  if (!enrichment.from_the_business && enrichment.emails.length === 0 && enrichment.social_media.length === 0 && enrichment.extra_links.length === 0) enrichment.empty = true;
  return enrichment;
};

// Fetch place details
async function getPlaceDetails(place_id) {
  const fields = [
    "name", "geometry/location", "formatted_address", "vicinity", "international_phone_number",
    "website", "url", "opening_hours/weekday_text", "business_status", "price_level",
    "plus_code", "types", "rating", "user_ratings_total", "photos", "editorial_summary"
  ].join(",");
  const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${place_id}&fields=${fields}&key=${GOOGLE_API_KEY}`;
  const resp = await fetch(url);
  return (await resp.json()).result;
}

// Example search endpoint
app.get("/search", async (req, res) => {
  try {
    const query = req.query.q;
    const radius = req.query.radius || 2000;
    const type = req.query.type || "restaurant";
    const loc = req.query.loc || "28.6139,77.2090";
    const url = `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${loc}&radius=${radius}&type=${type}&keyword=${query}&key=${GOOGLE_API_KEY}`;
    const resp = await fetch(url);
    const data = await resp.json();
    const results = [];
    for (const place of data.results) {
      const details = await getPlaceDetails(place.place_id);
      const enrichment = await buildEnrichment({ website: details?.website, mapsUrl: details?.url });
      results.push({ ...place, ...details, fallback_data: enrichment });
    }
    res.json({ total_results: results.length, results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
