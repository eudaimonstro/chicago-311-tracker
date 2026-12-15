# Chicago 311 response tracker

How long does the City of Chicago take to close a 311 service request, and does it depend on which ward you live in?

This project pulls every 311 request from the last 180 days out of the city's open data portal each night, loads it into SQLite, computes response-time measures by ward and request type, and publishes a small static site with a ward map, weekly trend, and request-type rankings.

**Live site:** _coming soon (GitHub Pages)_

## How it works

```
City of Chicago SODA API ──► pipeline/fetch.py ──► SQLite ──► pipeline/metrics.py ──► site/data/metrics.json ──► static site
   (311 requests, wards)      paginated pull        (data/)     medians, p90, % in 7d                         (vanilla JS + SVG)
```

A GitHub Actions workflow runs the whole thing nightly at 3:30 AM Central, runs the tests first, and deploys the result to GitHub Pages. There is no server and nothing to pay for.

| Piece | What it does |
|---|---|
| `pipeline/fetch.py` | Pages through the [311 Service Requests](https://data.cityofchicago.org/Service-Requests/311-Service-Requests/v6vf-nfxy) dataset 50,000 rows at a time with retry and backoff, normalizes types, and upserts into SQLite. Also saves the 2023 ward boundaries as GeoJSON. |
| `pipeline/metrics.py` | Computes counts, median and 90th-percentile days to close, and the share closed within a week, overall, by request type, by ward, and by ward × type for the 15 most common types. |
| `site/` | One HTML page, no framework and no build step. Choropleth ward map with a click-through ward breakdown (each request type vs. citywide), weekly trend of volume or share closed within a week, ranked request types, sortable table view, CSV export, shareable links (filters live in the URL), light and dark mode. |
| `tests/` | pytest suite: metric logic and API row normalization, plus headless-Chrome smoke tests that build the site from a seeded synthetic dataset and check what actually renders (map, ward panel from a link, trend toggle, CSV export). |

## Measuring response time honestly

"Median days to close" only sees requests that have closed, so a request type with a big open backlog looks faster than it is. The site pairs it with a second measure that can't be gamed that way: **of requests at least 7 days old, what share closed within 7 days?** Open requests count against it.

Other choices:

- Duplicate requests and "311 Information Only" calls are excluded.
- Request types the system closes on intake (90th percentile under an hour, such as Aircraft Noise Complaints, which are forwarded to the airport) are detected automatically and set aside. They were over a third of all requests and pulled the citywide median to zero. The site lists them.
- Any number built from fewer than 25 requests is hidden rather than shown.
- "Closed" is the city's ticket status, not confirmation that the problem was fixed.

## Run it locally

Python 3.10+ and nothing else. The pipeline uses only the standard library.

```bash
python -m pipeline --days 30        # fetch the last 30 days and build site/data/
python -m http.server -d site 8000  # open http://localhost:8000
pip install pytest && python -m pytest
```

`python -m pipeline --skip-fetch` rebuilds the JSON from the existing database. Set `SOCRATA_APP_TOKEN` to use a free Socrata app token if you hit rate limits.

## Data

City of Chicago, [311 Service Requests](https://data.cityofchicago.org/Service-Requests/311-Service-Requests/v6vf-nfxy) and [Boundaries – Wards (2023–)](https://data.cityofchicago.org/d/p293-wvbd), published under the city's [open data terms](https://www.chicago.gov/city/en/narr/foia/data_disclaimer.html).
