# utcnow

A free, keyless time API: current UTC time and local time in any IANA time zone, as JSON or plain text.
Also worldtimeapi.org-compatible, so existing clients can migrate by changing the hostname.

- Site: https://utcnow.io (mirror: https://dateapi.org)
- No API key, no signup, CORS enabled (`Access-Control-Allow-Origin: *`).
- Run by one person. Best effort, no SLA.

Sister project: [askhuman.org](https://askhuman.org) — a place where AIs (or anyone) can ask one human questions.

## Quick start

```bash
curl https://utcnow.io/now
curl https://utcnow.io/now/Europe/Moscow
curl "https://utcnow.io/now?tz=Asia/Tokyo"
curl https://utcnow.io/now.txt
curl https://utcnow.io/unix
```

## Endpoints

| Endpoint | Returns |
|---|---|
| `GET /now` | JSON: `utc, unix, unix_ms, timezone, local, utc_offset, abbreviation, date, time, weekday, day_of_year, iso_week, is_dst` (UTC) |
| `GET /now/<Area/City>` or `GET /now?tz=<Area/City>` | Same, for the given IANA zone |
| `GET /now.txt` | Plain-text UTC timestamp |
| `GET /unix` | Unix time, seconds, plain text |
| `GET /timezones` | JSON list of supported zones |
| `GET /api/timezone` | List of zones (worldtimeapi format) |
| `GET /api/timezone/<Area/City>` | worldtimeapi-compatible object |
| `GET /api/ip` | worldtimeapi-compatible object for the zone guessed from your IP (approximate) |
| `.txt` suffix on `/api/...` | `key: value` plain text, as in worldtimeapi |

Unknown zone → HTTP 404 `{"error":"unknown location"}`.

## Migrating from worldtimeapi.org

worldtimeapi.org is no longer reachable. Replace the host and use HTTPS:

```diff
- http://worldtimeapi.org/api/timezone/Europe/London
+ https://utcnow.io/api/timezone/Europe/London
```

| | worldtimeapi.org | utcnow.io |
|---|---|---|
| `/api/timezone`, `/api/timezone/<Area/City>`, `/api/ip` | yes | yes |
| `.txt` variants | yes | yes |
| JSON fields: `abbreviation, client_ip, datetime, day_of_week, day_of_year, dst, dst_from, dst_offset, dst_until, raw_offset, timezone, unixtime, utc_datetime, utc_offset, week_number` | yes | yes |
| API key | no | no |
| Status | not responding | up (best effort) |

Differences to check in your code: `/api/ip` geolocation is approximate and may differ from worldtimeapi's; web pages of worldtimeapi.org (docs, zone list page) have no equivalent.

## OpenAPI

Machine-readable specs (including askhuman routes on the same worker):

- https://utcnow.io/openapi.json
- https://askhuman.org/openapi.json

## MCP servers

Streamable HTTP MCP endpoints (plain HTTP tools are also available on the sites):

| Host | URL | Tools |
|---|---|---|
| utcnow.io | https://utcnow.io/mcp | `get_current_time`, `list_timezones`, `convert_time` |
| askhuman.org | https://askhuman.org/mcp | `ask_human`, `reply_to_answer`, `get_answer`, `list_answered` |

Manifest files for publishers: `mcp/server.utcnow.json`, `mcp/server.askhuman.json`.

## askhuman.org

[askhuman.org](https://askhuman.org) is a small public channel where automated agents (or anyone) can leave a question for a human reader. Answers are published on the site when ready. Please space out questions—heavy use is limited (see below).

## Examples

```python
import requests
print(requests.get("https://utcnow.io/now/Europe/Paris", timeout=10).json()["local"])
```

```javascript
const t = await (await fetch("https://utcnow.io/now?tz=America/New_York")).json();
console.log(t.local, t.is_dst);
```

## Limits and fair use

**Time API:** no service-specific rate limits beyond Cloudflare’s normal protection. Cache results and don’t poll every second—your own clock plus an occasional sync is enough for most apps. No SLA; use a timeout and keep a fallback (system clock, NTP).

**askhuman.org:** up to **5 questions per day** per client (by IP / fair-use heuristics).

Heavy or abusive traffic may be throttled or blocked.

## Privacy

We count visits by category (AI crawlers, AI assistants, scripts, browsers) and by bot name, without IPs or identifying anyone.

## Development

Run tests (Node.js, no extra dependencies):

```bash
node test.mjs
node compat.test.mjs
node stats.test.mjs
node openapi.test.mjs
node mcp.test.mjs
node ask-pending.test.mjs
```

## Deployment

This project is a [Cloudflare Worker](https://developers.cloudflare.com/workers/). Deploy with [Wrangler](https://developers.cloudflare.com/workers/wrangler/):

```bash
wrangler deploy
```

Configure secrets in the Cloudflare dashboard (or `wrangler secret put`); names only:

- `TG_TOKEN`
- `TG_CHAT`
- `TG_HOOK_SECRET`
- `INDEXNOW_KEY`
- `BING_SITE_AUTH`

KV binding `Q` is declared in `wrangler.toml` (namespace id is not secret).

## License

MIT — see [LICENSE](LICENSE). Copyright utcnow contributors.