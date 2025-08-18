import express from "express";
import puppeteer from "puppeteer";
import dotenv from "dotenv";
import fs from "fs/promises";
import {
  randomDelay,
  generateGrid,
  axiosWithRetry
} from "./utils.js";

// --- CONFIGURATION ---
dotenv.config();

const {
  GOOGLE_API_KEY,
  PORT = 8080,
  PROXIES,
  MAX_RETRIES = 3,
  INITIAL_BACKOFF = 1000,
  MIN_DELAY = 100,
  MAX_DELAY = 500,
  GRID_SEARCH_ENABLED = "true",
  GRID_POINTS = 8,
  FALLBACK_SCRAPING_ENABLED = "true",
  MAX_CONCURRENT_SESSIONS = 5,
  PUPPETEER_EXECUTABLE_PATH,
} = process.env;

if (!GOOGLE_API_KEY) {
  console.error("FATAL: GOOGLE_API_KEY is not defined in the .env file.");
  process.exit(1);
}

const proxies = PROXIES ? PROXIES.split(",") : [];
const gridSearchEnabled = GRID_SEARCH_ENABLED === "true";
const fallbackScrapingEnabled = FALLBACK_SCRAPING_ENABLED === "true";

// --- LOGGING ---
const log = async (message) => {
  const timestamp = new Date().toISOString();
  await fs.appendFile("server.log", `${timestamp} - ${message}\n`);
};

// --- PUPPETEER LOGIC (from old index.js) ---
const LAUNCH_OPTS = {
  headless: "new",
  args: [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-zygote",
    "--single-process",
    "--incognito",
  ],
  executablePath: PUPPETEER_EXECUTABLE_PATH || undefined,
  timeout: 60000,
};

const scrapeWebsite = async (url) => {
  if (!url) return {};
  let browser;
  try {
    browser = await puppeteer.launch(LAUNCH_OPTS);
    const page = await browser.newPage();
    await page.goto(url, {
      waitUntil: "networkidle2",
      timeout: 60000
    });
    const data = await page.evaluate(() => {
      const emailRegex = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi;
      const socials = ["facebook.com", "instagram.com", "twitter.com", "x.com", "linkedin.com", "youtube.com", "t.me", "wa.me", "pinterest.com"];
      const text = document.body.innerText || "";
      const emails = Array.from(new Set((text.match(emailRegex) || []).map(e => e.trim())));
      const links = Array.from(document.querySelectorAll("a[href]")).map(a => a.href).filter(href => socials.some(s => href.includes(s)));
      const social_links = Array.from(new Set(links));
      return {
        emails,
        social_links
      };
    });
    return {
      website_emails: data.emails || [],
      website_social_links: data.social_links || []
    };
  } catch (e) {
    return {
      website_error: e.message
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
};

const buildEnrichment = async ({
  website,
  mapsUrl
}) => {
  if (!fallbackScrapingEnabled) return {
    empty: true
  };
  log(`Starting fallback scraping for website: ${website}`);
  const site = await scrapeWebsite(website);
  const enrichment = {
    emails: Array.from(new Set([...(site.website_emails || [])])),
    social_media: Array.from(new Set([...(site.website_social_links || [])])),
    errors: [],
  };
  if (site.website_error) enrichment.errors.push({
    source: "website",
    message: site.website_error
  });
  if (enrichment.emails.length === 0 && enrichment.social_media.length === 0) enrichment.empty = true;
  return enrichment;
};

// --- GOOGLE API HELPERS ---
const getCityCoordinates = async (city) => {
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(city)}&key=${GOOGLE_API_KEY}`;
  const response = await axiosWithRetry({
    url,
    method: "GET"
  }, {
    retries: MAX_RETRIES,
    backoff: INITIAL_BACKOFF,
    proxies
  });
  const data = response.data;
  if (data.status !== "OK" || !data.results[0]) {
    throw new Error(`Geocoding failed for city "${city}": ${data.status}`);
  }
  return data.results[0].geometry.location; // { lat, lng }
};

const getPlaceDetails = async (place_id) => {
  const fields = "name,geometry/location,formatted_address,website,url,international_phone_number,business_status,types,rating,user_ratings_total";
  const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${place_id}&fields=${fields}&key=${GOOGLE_API_KEY}`;
  const response = await axiosWithRetry({
    url,
    method: "GET"
  }, {
    retries: MAX_RETRIES,
    backoff: INITIAL_BACKOFF,
    proxies
  });
  return response.data.result;
};

// --- MAIN SCRAPER LOGIC ---
const runScrape = async ({
  city,
  keyword,
  radius = 50000,
  areas = []
}) => {
  const cityCoords = await getCityCoordinates(city);
  let searchPoints = [{ ...cityCoords,
    area: city
  }]; // Use lng for lon

  if (gridSearchEnabled && areas.length === 0) {
    log(`Grid search enabled. Generating ${GRID_POINTS} points around ${city}.`);
    const grid = generateGrid(cityCoords.lat, cityCoords.lng, radius, GRID_POINTS);
    searchPoints = grid.map(p => ({
      lat: p.lat,
      lng: p.lon,
      area: "grid_point"
    }));
  } else if (areas.length > 0) {
    log(`Scraping specific areas: ${areas.join(", ")}`);
    searchPoints = await Promise.all(areas.map(async (area) => {
      const coords = await getCityCoordinates(`${area}, ${city}`);
      return { ...coords,
        area
      };
    }));
  }

  const allResults = new Map();
  const retryLogs = [];

  for (const point of searchPoints) {
    let nextPageToken = null;
    do {
      const url = `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${point.lat},${point.lng}&radius=${radius}&keyword=${encodeURIComponent(keyword)}&key=${GOOGLE_API_KEY}${nextPageToken ? `&pagetoken=${nextPageToken}` : ''}`;
      try {
        await randomDelay(MIN_DELAY, MAX_DELAY);
        const response = await axiosWithRetry({
          url,
          method: "GET"
        }, {
          retries: MAX_RETRIES,
          backoff: INITIAL_BACKOFF,
          proxies
        });
        const data = response.data;

        for (const place of data.results) {
          if (!allResults.has(place.place_id)) {
            allResults.set(place.place_id, { ...place,
              search_area: point.area
            });
          }
        }
        nextPageToken = data.next_page_token;
        if (nextPageToken) {
          log(`Found next page token, waiting 2 seconds before next request...`);
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      } catch (error) {
        log(`ERROR during nearby search for point ${point.lat},${point.lng}: ${error.message}`);
        retryLogs.push({
          point,
          error: error.message,
          timestamp: new Date().toISOString()
        });
        nextPageToken = null; // Stop pagination on error for this point
      }
    } while (nextPageToken);
  }

  const detailedResults = [];
  for (const place of allResults.values()) {
    try {
      const details = await getPlaceDetails(place.place_id);
      const fallback_data = await buildEnrichment({
        website: details?.website,
        mapsUrl: details?.url
      });
      detailedResults.push({ ...place,
        ...details,
        fallback_data
      });
    } catch (error) {
      log(`ERROR fetching details for place_id ${place.place_id}: ${error.message}`);
      retryLogs.push({
        place_id: place.place_id,
        error: error.message,
        timestamp: new Date().toISOString()
      });
    }
  }

  return {
    total_results: detailedResults.length,
    results: detailedResults,
    retry_logs: retryLogs
  };
};

// --- EXPRESS SERVER ---
const app = express();
app.use(express.json());

let activeSessions = 0;

app.post("/scrape", async (req, res) => {
  const {
    city,
    keyword,
    radius,
    areas
  } = req.body;
  if (!city || !keyword) {
    return res.status(400).json({
      error: "Missing required fields: 'city' and 'keyword' are required."
    });
  }

  if (activeSessions >= MAX_CONCURRENT_SESSIONS) {
    return res.status(429).json({
      error: "Too many concurrent requests. Please try again later."
    });
  }

  activeSessions++;
  log(`Starting scrape job for city="${city}" keyword="${keyword}". Active sessions: ${activeSessions}`);

  try {
    const results = await runScrape({
      city,
      keyword,
      radius,
      areas
    });
    res.json(results);
  } catch (error) {
    log(`FATAL SCRAPE ERROR for city="${city}" keyword="${keyword}": ${error.message}`);
    res.status(500).json({
      error: error.message
    });
  } finally {
    activeSessions--;
    log(`Finished scrape job for city="${city}" keyword="${keyword}". Active sessions: ${activeSessions}`);
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  log("Server started.");
});
