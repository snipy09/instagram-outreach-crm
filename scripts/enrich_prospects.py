"""
V2A Off-Platform Prospect Enricher (Scrapling + ScrapeGraphAI)

Fetches prospect external websites / Linktrees completely offline from Instagram
sessions using Scrapling, extracts structured offer/hook data via ScrapeGraphAI,
and writes verified observations back to SQLite `prospects`.
"""
import json
import os
import sqlite3
from pathlib import Path
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")
DB_PATH = ROOT / "data" / "accounts" / "instagram.db"


def fetch_page_html(url: str) -> str:
    try:
        from scrapling.fetchers import StealthyFetcher
        page = StealthyFetcher.fetch(url, headless=True, network_idle=True, timeout=20000)
        return page.html_content or ""
    except Exception:
        from scrapling.fetchers import Fetcher
        page = Fetcher.get(url, timeout=15)
        return page.html_content or ""


def extract_with_scrapegraph(url: str, html: str) -> dict:
    from scrapegraphai.graphs import SmartScraperGraph

    keys = [k.strip() for k in os.getenv("AI_API_KEYS", "").split(",") if k.strip()]
    api_key = keys[0] if keys else os.getenv("AI_API_KEY", "")
    model = os.getenv("AI_MODEL_NAME", "gemini-3-flash-preview")

    graph_config = {
        "llm": {
            "api_key": api_key,
            "model": f"google_genai/{model}" if not model.startswith("google_genai/") else model,
        },
        "verbose": False,
        "headless": True,
    }
    prompt = (
        "Extract ONLY verified facts from this coach/consultant page as JSON with keys: "
        "offer (string), targetAudience (string), bookingTool (string), "
        "contentGap (string), personalizationHook (string)."
    )
    graph = SmartScraperGraph(prompt=prompt, source=html or url, config=graph_config)
    res = graph.run()
    return res if isinstance(res, dict) else {"raw": str(res)}


def main(limit: int = 10) -> None:
    if not DB_PATH.exists():
        print(f"DB not found at {DB_PATH}")
        return

    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        """SELECT id, username, website FROM prospects
           WHERE website IS NOT NULL AND website != ''
             AND (verified_facts IS NULL OR verified_facts = '[]')
             AND stage IN ('NEW', 'READY_FOR_OUTREACH', 'QUALIFIED')
           LIMIT ?""",
        (limit,),
    ).fetchall()

    print(f"Found {len(rows)} prospect(s) to enrich off-platform...")
    for row in rows:
        try:
            html = fetch_page_html(row["website"])
            extracted = extract_with_scrapegraph(row["website"], html[:25000])
            facts = [f"{k}: {v}" for k, v in extracted.items() if v]
            opp = extracted.get("contentGap") or extracted.get("personalizationHook") or ""
            conn.execute(
                """UPDATE prospects
                   SET verified_facts = ?, opportunity = COALESCE(NULLIF(?, ''), opportunity),
                       updated_at = datetime('now')
                   WHERE id = ?""",
                (json.dumps(facts[:6]), str(opp)[:240], row["id"]),
            )
            conn.commit()
            print(f"Enriched @{row['username']} ({len(facts)} facts)")
        except Exception as exc:
            print(f"Skipped @{row['username']}: {exc}")

    conn.close()


if __name__ == "__main__":
    main()
