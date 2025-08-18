/**
 * @file Smart Google Maps Scraper
 * @description This file contains the core logic for a scalable and robust Google Maps scraper.
 *
 * ARCHITECTURE:
 * 1. Express Server: A simple Express server is set up to expose a `/scrape` endpoint.
 * 2. Configuration: All settings are managed via environment variables in a `.env` file, loaded by `dotenv`.
 * 3. Utility Functions: Helper functions for grid generation, proxy management, and API retries are in `utils.js`.
 * 4. Main Scrape Logic (`runScrape`):
 *    - Takes a city, keyword, and other parameters.
 *    - Converts the city to coordinates using the Geocoding API.
 *    - If enabled, generates a grid of search points to cover a large area.
 *    - Performs a Google Places 'Nearby Search' for each point, handling pagination.
 *    - De-duplicates all found places by their `place_id`.
 *    - Performs 'Place Details' lookups for each unique place.
 *    - If enabled, performs fallback scraping using Puppeteer.
 * 5. Fallback Scraping (`buildEnrichment` and helper functions):
 *    - To improve performance, a single Puppeteer browser is launched for the entire job.
 *    - To prevent resource exhaustion, scraping tasks are processed in concurrent batches.
 *    - If a business has a website, it's scraped for emails, phones, and social media.
 *    - If not, the Google Maps profile is scraped for social media and recent posts.
 * 6. Logging: All major actions and errors are logged to `server.log`.
 */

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
  MAX_CONCURRENT_SCRAPES = 5,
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

// --- PUPPETEER LOGIC (ENHANCED) ---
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

const scrapeWebsite = async (browser, url) => {
  if (!url) return {};
  let page;
  try {
    page = await browser.newPage();
    await page.goto(url, {
      waitUntil: "networkidle2",
      timeout: 60000
    });
    const data = await page.evaluate(() => {
      const emailRegex = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi;
      const phoneRegex = /(?:(?:\+?1\s*(?:[.-]\s*)?)?(?:\(\s*([2-9]1[02-9]|[2-9][02-8]1|[2-9][02-8][02-9])\s*\)|([2-9]1[02-9]|[2-9][02-8]1|[2-9][02-8][02-9]))\s*(?:[.-]\s*)?)?([2-9]1[02-9]|[2-9][02-8][02-9])\s*(?:[.-]\s*)?([0-9]{4})(?:\s*(?:#|x\.?|ext\.?|extension)\s*(\d+))?/gi;
      const socials = ["facebook.com", "instagram.com", "twitter.com", "x.com", "linkedin.com", "youtube.com", "t.me", "wa.me", "pinterest.com"];
      const text = document.body.innerText || "";
      const emails = Array.from(new Set((text.match(emailRegex) || []).map(e => e.trim())));
      const phones = Array.from(new Set((text.match(phoneRegex) || []).map(p => p.trim())));
      const links = Array.from(document.querySelectorAll("a[href]")).map(a => a.href).filter(href => socials.some(s => href.includes(s)));
      const social_links = Array.from(new Set(links));
      return {
        emails,
        phones,
        social_links
      };
    });
    return {
      emails: data.emails || [],
      phones: data.phones || [],
      social_media: data.social_links || []
    };
  } catch (e) {
    return {
      error: e.message
    };
  } finally {
    if (page) await page.close().catch(() => {});
  }
};

const scrapeMapsProfile = async (browser, mapsUrl) => {
  if (!mapsUrl) return {};
  let page;
  try {
    page = await browser.newPage();
    await page.goto(mapsUrl, {
      waitUntil: "networkidle2",
      timeout: 60000
    });
    const data = await page.evaluate(() => {
      const socials = ["facebook.com", "instagram.com", "twitter.com", "x.com", "linkedin.com", "youtube.com"];
      const links = Array.from(document.querySelectorAll("a[href]")).map(a => a.href).filter(href => socials.some(s => href.includes(s)));
      const social_links = Array.from(new Set(links));
      const posts = [];
      const updates_section = document.querySelector('div[aria-label*="Updates"]');
      if (updates_section) {
        const post_elements = updates_section.querySelectorAll('div[jsaction*="click:"]');
        post_elements.forEach(p => {
          if (p.innerText) posts.push(p.innerText.trim());
        });
      }
      return {
        social_links,
        posts
      };
    });
    return {
      social_media: data.social_links || [],
      posts: data.posts || []
    };
  } catch (e) {
    return {
      error: e.message
    };
  } finally {
    if (page) await page.close().catch(() => {});
  }
};

const buildEnrichment = async (browser, {
  website,
  mapsUrl
}) => {
  if (!fallbackScrapingEnabled || !browser) return {
    empty: true
  };
  let enrichment = {};
  const errors = [];
  if (website) {
    log(`Scraping website: ${website}`);
    const siteData = await scrapeWebsite(browser, website);
    if (siteData.error) errors.push({
      source: "website",
      message: siteData.error
    });
    enrichment = { ...siteData
    };
  } else if (mapsUrl) {
    log(`No website found, scraping maps profile: ${mapsUrl}`);
    const mapsData = await scrapeMapsProfile(browser, mapsUrl);
    if (mapsData.error) errors.push({
      source: "maps_profile",
      message: mapsData.error
    });
    enrichment = { ...mapsData
    };
  }
  enrichment.errors = errors;
  if (Object.keys(enrichment).length <= 1) enrichment.empty = true;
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
  return data.results[0].geometry.location;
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

// --- MAIN SCRAPER LOGIC (MODIFIED WITH BATCHING) ---
const runScrape = async ({
  city,
  keyword,
  radius = 50000,
  areas = []
}) => {
  let browser;
  if (fallbackScrapingEnabled) {
    log("Fallback scraping is enabled, launching browser...");
    browser = await puppeteer.launch(LAUNCH_OPTS);
  }

  try {
    const cityCoords = await getCityCoordinates(city);
    let searchPoints = [{ ...cityCoords,
      area: city
    }];
    if (gridSearchEnabled && areas.length === 0) {
      const grid = generateGrid(cityCoords.lat, cityCoords.lng, radius, GRID_POINTS);
      searchPoints = grid.map(p => ({
        lat: p.lat,
        lng: p.lon,
        area: "grid_point"
      }));
    } else if (areas.length > 0) {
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
          if (nextPageToken) await new Promise(resolve => setTimeout(resolve, 2000));
        } catch (error) {
          log(`ERROR during nearby search for point ${point.lat},${point.lng}: ${error.message}`);
          retryLogs.push({
            point,
            error: error.message,
            timestamp: new Date().toISOString()
          });
          nextPageToken = null;
        }
      } while (nextPageToken);
    }

    // --- BATCH PROCESSING LOGIC ---
    const placesToScrape = Array.from(allResults.values());
    const batchSize = parseInt(MAX_CONCURRENT_SCRAPES, 10) || 5;
    const detailedResults = [];
    log(`Found ${placesToScrape.length} unique places. Starting enrichment in batches of ${batchSize}.`);

    for (let i = 0; i < placesToScrape.length; i += batchSize) {
      const batch = placesToScrape.slice(i, i + batchSize);
      log(`Processing batch ${i / batchSize + 1}...`);
      const batchPromises = batch.map(place => (async () => {
        try {
          const details = await getPlaceDetails(place.place_id);
          const fallback_data = await buildEnrichment(browser, {
            website: details?.website,
            mapsUrl: details?.url
          });
          detailedResults.push({ ...place,
            ...details,
            fallback_data
          });
        } catch (error) {
          log(`ERROR during enrichment for place_id ${place.place_id}: ${error.message}`);
          retryLogs.push({
            place_id: place.place_id,
            error: error.message,
            timestamp: new Date().toISOString()
          });
        }
      })());
      await Promise.all(batchPromises);
    }

    return {
      total_results: detailedResults.length,
      results: detailedResults,
      retry_logs: retryLogs
    };
  } finally {
    if (browser) {
      log("Closing browser...");
      await browser.close().catch(() => {});
    }
  }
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
