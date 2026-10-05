#!/usr/bin/env python3
"""Collecte les séances de cinéma et produit les fichiers JSON lus par l'application web.

Sources :
  - Allociné (API JSON interne du site) : séances, versions, pays, genres, notes presse/spectateurs
  - ugc.fr (fragment HTML des séances d'un cinéma) : heure de fin => heure exacte de début du film,
    labels UGC, note des spectateurs UGC
  - Wikidata + jeux de données IMDb (facultatif) : note IMDb
  - OMDb (facultatif, si la variable d'environnement OMDB_API_KEY est définie) : Rotten Tomatoes, Metacritic

Uniquement la bibliothèque standard Python (3.9+).

Usage : python3 scraper/scrape.py [--out site/data] [--days 7] [--only B9052,C0159] [--no-external]
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import gzip
import html
import io
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.abspath(__file__))
TZ = ZoneInfo("Europe/Paris")
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
ALLOCINE = "https://www.allocine.fr"
UGC = "https://www.ugc.fr"

_log_lock = threading.Lock()


def log(*a):
    with _log_lock:
        print(*a, file=sys.stderr, flush=True)


# Délai minimal entre deux requêtes vers un même site (Allociné limite le débit : erreurs 429)
MIN_INTERVAL = {"www.allocine.fr": 0.4, "www.ugc.fr": 0.15}
_next_slot = {}
_slot_lock = threading.Lock()


def _wait_turn(host):
    gap = MIN_INTERVAL.get(host)
    if not gap:
        return
    with _slot_lock:
        now = time.monotonic()
        slot = max(now, _next_slot.get(host, 0.0))
        _next_slot[host] = slot + gap
    if slot > now:
        time.sleep(slot - now)


def _pause(host, seconds):
    """Retarde toutes les requêtes suivantes vers ce site (après un 429)."""
    with _slot_lock:
        _next_slot[host] = max(_next_slot.get(host, 0.0), time.monotonic() + seconds)


def fetch(url, *, accept="*/*", retries=5, timeout=60, data=None, headers=None):
    h = {"User-Agent": UA, "Accept": accept, "Accept-Encoding": "gzip", "Accept-Language": "fr-FR,fr;q=0.9"}
    h.update(headers or {})
    host = urllib.parse.urlsplit(url).hostname
    last = None
    for attempt in range(retries):
        _wait_turn(host)
        try:
            req = urllib.request.Request(url, headers=h, data=data)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                body = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                return body
        except urllib.error.HTTPError as e:
            last = e
            if e.code in (400, 401, 403, 404):
                break
            if e.code in (429, 503):
                try:
                    wait = float(e.headers.get("Retry-After") or 0)
                except ValueError:
                    wait = 0
                wait = max(wait, 15 * (attempt + 1))
                _pause(host, wait)
                continue
        except Exception as e:  # réseau, timeout...
            last = e
        time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"échec {url}: {last}")


def fetch_json(url, **kw):
    return json.loads(fetch(url, accept="application/json", **kw))


# --------------------------------------------------------------------------- Allociné

def hm(minutes):
    minutes %= 1440
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def runtime_minutes(s):
    m = re.match(r"\s*(\d+)h\s*(\d+)", s or "")
    if not m:
        return None
    v = int(m.group(1)) * 60 + int(m.group(2))
    return v or None


def allocine_movie(m):
    """Normalise la fiche film Allociné (sous-ensemble utile)."""
    stats = m.get("stats") or {}
    rel = None
    cert = None
    for r in m.get("releases") or []:
        if r.get("releaseDate") and not rel:
            rel = r["releaseDate"].get("date")
        if r.get("certificate") and not cert:
            cert = r["certificate"].get("label")
    directors = [
        " ".join(x for x in (c["person"].get("firstName"), c["person"].get("lastName")) if x)
        for c in (m.get("credits") or [])
        if (c.get("position") or {}).get("name") == "DIRECTOR" and c.get("person")
    ]
    cast = []
    for e in ((m.get("cast") or {}).get("edges") or [])[:4]:
        a = (e.get("node") or {}).get("actor") or {}
        n = " ".join(x for x in (a.get("firstName"), a.get("lastName")) if x)
        if n:
            cast.append(n)
    flags = m.get("flags") or {}
    labels = []
    if flags.get("isLesIndes"):
        labels.append("Allociné Les Indés")
    poster = (m.get("poster") or {}).get("url")
    if poster:
        poster = poster.replace("/img/", "/c_310_420/img/", 1) if "/c_" not in poster else poster
    syn = re.sub(r"<[^>]+>", "", m.get("synopsis") or "").strip()
    return {
        "id": str(m["internalId"]),
        "title": m.get("title"),
        "originalTitle": m.get("originalTitle"),
        "year": ((m.get("data") or {}).get("productionYear")),
        "runtime": runtime_minutes(m.get("runtime")),
        "genres": [g.get("translate") for g in (m.get("genres") or []) if g.get("translate")],
        "countries": [c.get("localizedName") or c.get("name") for c in (m.get("countries") or [])],
        "languages": m.get("languages") or [],
        "release": rel,
        "certificate": cert if cert and cert != "Tout public" else None,
        "directors": directors,
        "cast": cast,
        "synopsis": syn,
        "poster": poster,
        "url": f"{ALLOCINE}/film/fichefilm_gen_cfilm={m['internalId']}.html",
        "ratings": {
            "allocinePress": round(stats["pressReview"]["score"], 1) if (stats.get("pressReview") or {}).get("score") else None,
            "allocinePressCount": (stats.get("pressReview") or {}).get("count"),
            "allocineSpectators": round(stats["userRating"]["score"], 1) if (stats.get("userRating") or {}).get("score") else None,
            "allocineSpectatorsCount": (stats.get("userRating") or {}).get("count"),
        },
        "labels": labels,
    }


def is_french_language(movie):
    langs = movie.get("languages") or []
    if langs:
        return langs[0] == "FRENCH"
    return "France" in (movie.get("countries") or [])


def allocine_showtimes(theater, day):
    """Retourne (films, séances) Allociné pour un cinéma et un jour donnés."""
    movies, shows = {}, []
    page, total = 1, 1
    while page <= total:
        url = f"{ALLOCINE}/_/showtimes/theater-{theater}/d-{day}/p-{page}/"
        j = fetch_json(url)
        if j.get("error"):
            break
        total = int((j.get("pagination") or {}).get("totalPages") or 1)
        for r in j.get("results") or []:
            m = r.get("movie")
            if not m or "internalId" not in m:
                continue
            mv = allocine_movie(m)
            movies[mv["id"]] = mv
            for key, lst in (r.get("showtimes") or {}).items():
                for s in lst or []:
                    tags = s.get("tags") or []
                    dv = (s.get("diffusionVersion") or "").upper()
                    if dv == "ORIGINAL" or key.startswith("original"):
                        version = {"original": "VO", "original_st": "VOST", "original_sme": "VOST-SME"}.get(key, "VO")
                        vo = True
                    else:
                        version = "VF"
                        vo = is_french_language(mv) or dv == "LOCAL"
                    fmt = []
                    for e in s.get("experience") or []:
                        if e not in ("PLF",):
                            fmt.append(e.replace("_", " ").title().replace("Imax", "IMAX").replace("4Dx", "4DX").replace("Screenx", "ScreenX"))
                    if any(t.lower() == "format.projection.3d" for t in tags):
                        fmt.append("3D")
                    ugc_id, booking = None, None
                    for tk in ((s.get("data") or {}).get("ticketing") or []):
                        for u in tk.get("urls") or []:
                            mm = re.search(r"reservationSeances\.html\?id=(\d+)", u)
                            if mm:
                                ugc_id = mm.group(1)
                                booking = f"{UGC}/reservationSeances.html?id={ugc_id}"
                            elif not booking and tk.get("provider") == "default":
                                booking = u
                    shows.append({
                        "movie": mv["id"],
                        "startsAt": s["startsAt"],
                        "version": version,
                        "vo": vo,
                        "fmt": fmt,
                        "preview": bool(s.get("isPreview")),
                        "ugcShowing": ugc_id,
                        "booking": booking,
                    })
        page += 1
    return movies, shows


# --------------------------------------------------------------------------- UGC

def _attr(block, name):
    m = re.search(name + r'="([^"]*)"', block)
    return html.unescape(m.group(1)).strip() if m else None


def ugc_showings(ugc_id, day):
    """Analyse le fragment HTML des séances UGC pour un cinéma et un jour."""
    url = f"{UGC}/showingsCinemaAjaxAction!getShowingsForCinemaPage.action?cinemaId={ugc_id}&date={day}"
    h = fetch(url, accept="text/html").decode("utf-8", "replace")
    films, shows = {}, []
    for part in h.split('id="bloc-showing-film-')[1:]:
        fid = part.split('"', 1)[0]
        buttons = re.findall(r"<button[^>]*data-showing=.*?</button>", part, re.S)
        if not buttons:
            continue
        dur = re.search(r"\((\d+)h(\d+)\)", part)
        runtime = int(dur.group(1)) * 60 + int(dur.group(2)) if dur else None
        note = re.search(r'class="average">\s*([\d,\.]+)', part)
        title = _attr(part, r'title') if 'goToFilm_' in part else None
        tm = re.search(r'id="goToFilm_\d+_info_title"[^>]*title="([^"]*)"', part, re.S)
        if tm:
            title = html.unescape(tm.group(1)).strip()
        films[fid] = {
            "ugcFilmId": fid,
            "title": title,
            "runtime": runtime,
            "rating": float(note.group(1).replace(",", ".")) if note else None,
            "label": _attr(part, "data-film-label") or None,
            "kind": _attr(part, "data-film-kind"),
            "url": f"{UGC}/film_{fid}.html",
        }
        for b in buttons:
            start = _attr(b, "data-seanceHour")
            end = re.search(r"\(fin (\d\d):(\d\d)\)", b)
            room = re.search(r'screening-room">\s*([^<]+?)\s*<', b)
            extra = [html.unescape(x).strip() for x in re.findall(r'class="screening-bottom[^"]*"[^>]*>\s*([^<]+?)\s*<', b)]
            shows.append({
                "showing": _attr(b, "data-showing"),
                "film": fid,
                "version": _attr(b, "data-version"),
                "start": start,
                "end": f"{end.group(1)}:{end.group(2)}" if end else None,
                "room": room.group(1) if room else None,
                "label": _attr(b, "data-labelNom") or None,
                "extra": extra,
            })
    return films, shows


def to_min(s):
    h, m = s.split(":")
    return int(h) * 60 + int(m)


# --------------------------------------------------------------------------- notes externes

def load_cache(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return {}


def wikidata_imdb(movies, cache):
    """Associe les films Allociné à leur identifiant IMDb via Wikidata (propriété P1265 -> P345)."""
    todo = [m for m in movies.values() if m["id"] not in cache.get("imdbIds", {}) or
            (cache["imdbIds"][m["id"]] is None and cache.get("imdbChecked", {}).get(m["id"], 0) < time.time() - 2 * 86400)]
    ids = cache.setdefault("imdbIds", {})
    checked = cache.setdefault("imdbChecked", {})
    for i in range(0, len(todo), 80):
        chunk = todo[i:i + 80]
        values = " ".join(f'"{m["id"]}"' for m in chunk)
        q = f"SELECT ?allo ?imdb WHERE {{ VALUES ?allo {{ {values} }} ?f wdt:P1265 ?allo . ?f wdt:P345 ?imdb . }}"
        try:
            j = fetch_json("https://query.wikidata.org/sparql?format=json&query=" + urllib.parse.quote(q),
                           headers={"User-Agent": "cine-seances/1.0 (https://github.com/vquemener/claudecodecloud)"})
        except Exception as e:
            log("wikidata:", e)
            return
        found = {}
        for b in j["results"]["bindings"]:
            found[b["allo"]["value"]] = b["imdb"]["value"]
        for m in chunk:
            ids[m["id"]] = found.get(m["id"])
            checked[m["id"]] = time.time()
    # Repli : recherche par titre original + année pour les films récents absents de Wikidata
    for m in movies.values():
        if ids.get(m["id"]) or checked.get(m["id"] + ":search", 0) > time.time() - 2 * 86400:
            continue
        checked[m["id"] + ":search"] = time.time()
        title = m.get("originalTitle") or m.get("title")
        year = m.get("year")
        if not title or not year:
            continue
        q = ('SELECT ?imdb ?date WHERE { ?f rdfs:label "%s"@%s ; wdt:P31 wd:Q11424 ; wdt:P345 ?imdb ; wdt:P577 ?date . }'
             % (title.replace('"', '\\"'), "fr" if is_french_language(m) else "en"))
        try:
            j = fetch_json("https://query.wikidata.org/sparql?format=json&query=" + urllib.parse.quote(q),
                           headers={"User-Agent": "cine-seances/1.0 (https://github.com/vquemener/claudecodecloud)"})
        except Exception as e:
            log("wikidata search:", title, e)
            continue
        best = None
        for b in j["results"]["bindings"]:
            d = b.get("date", {}).get("value", "")
            y = int(d[:4]) if d[:4].isdigit() else None
            if y is not None and abs(y - int(year)) <= 1:
                best = b["imdb"]["value"]
                break
        if best:
            ids[m["id"]] = best


def imdb_ratings(wanted):
    """Télécharge le jeu de données public IMDb des notes et retourne {tt: (note, votes)}."""
    if not wanted:
        return {}
    raw = fetch("https://datasets.imdbws.com/title.ratings.tsv.gz", timeout=180)
    try:
        raw = gzip.decompress(raw)
    except OSError:
        pass
    out = {}
    for line in io.StringIO(raw.decode("utf-8")):
        tt, _, rest = line.partition("\t")
        if tt in wanted:
            r, v = rest.strip().split("\t")
            out[tt] = (float(r), int(v))
    return out


def omdb(imdb_ids, cache, key):
    store = cache.setdefault("omdb", {})
    for tt in imdb_ids:
        c = store.get(tt)
        if c and c.get("at", 0) > time.time() - 3 * 86400:
            continue
        try:
            j = fetch_json(f"https://www.omdbapi.com/?i={tt}&apikey={urllib.parse.quote(key)}")
        except Exception as e:
            log("omdb:", tt, e)
            continue
        if j.get("Response") != "True":
            if "limit" in (j.get("Error") or "").lower():
                log("omdb: limite atteinte")
                return
            store[tt] = {"at": time.time()}
            continue
        rec = {"at": time.time()}
        for r in j.get("Ratings") or []:
            if r["Source"] == "Rotten Tomatoes":
                rec["rt"] = int(r["Value"].rstrip("%"))
            elif r["Source"] == "Metacritic":
                rec["metacritic"] = int(r["Value"].split("/")[0])
        if j.get("imdbRating") not in (None, "N/A"):
            rec["imdb"] = float(j["imdbRating"])
        store[tt] = rec


# --------------------------------------------------------------------------- orchestration

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(os.path.dirname(ROOT), "site", "data"))
    ap.add_argument("--config", default=os.path.join(ROOT, "cinemas.json"))
    ap.add_argument("--cache", default=os.path.join(os.path.dirname(ROOT), ".cache", "external.json"))
    ap.add_argument("--days", type=int)
    ap.add_argument("--only", help="liste d'identifiants Allociné séparés par des virgules")
    ap.add_argument("--no-external", action="store_true", help="ne pas interroger Wikidata/IMDb/OMDb")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--previous", help="URL des données publiées précédemment (…/data), "
                    "réutilisées pour les cinémas/jours dont la collecte a échoué")
    args = ap.parse_args()

    cfg = json.load(open(args.config))
    cinemas = cfg["cinemas"]
    if args.only:
        keep = set(args.only.split(","))
        cinemas = [c for c in cinemas if c["id"] in keep]
    ndays = args.days or cfg.get("days", 7)
    today = dt.datetime.now(TZ).date()
    days = [(today + dt.timedelta(days=i)).isoformat() for i in range(ndays)]
    ads_default = cfg.get("adsMinutes", {})

    movies = {}
    ugc_films = {}
    lock = threading.Lock()
    result = {c["id"]: {} for c in cinemas}
    errors = []
    failed = set()

    def job(cin, day):
        try:
            mv, shows = allocine_showtimes(cin["id"], day)
        except Exception as e:
            errors.append(f"allocine {cin['id']} {day}: {e}")
            failed.add((cin["id"], day))
            mv, shows = {}, []
        uf, us = {}, []
        if cin.get("ugcId"):
            try:
                uf, us = ugc_showings(cin["ugcId"], day)
            except Exception as e:
                errors.append(f"ugc {cin['ugcId']} {day}: {e}")
        return cin, day, mv, shows, uf, us

    tasks = [(c, d) for c in cinemas for d in days]
    log(f"{len(cinemas)} cinémas x {len(days)} jours = {len(tasks)} tâches")
    t0 = time.time()
    with cf.ThreadPoolExecutor(args.workers) as ex:
        for n, (cin, day, mv, shows, uf, us) in enumerate(ex.map(lambda t: job(*t), tasks), 1):
            with lock:
                movies.update(mv)
            ads = ads_default.get(cin.get("chain"), ads_default.get("Indépendant", 10))
            ugc_by_showing = {s["showing"]: s for s in us}
            matched = set()
            film_to_movie = {}
            out = []
            for s in shows:
                start_dt = dt.datetime.fromisoformat(s["startsAt"])
                start_min = start_dt.hour * 60 + start_dt.minute
                rec = {
                    "m": s["movie"],
                    "t": start_dt.strftime("%H:%M"),
                    "v": s["version"],
                    "vo": s["vo"],
                }
                if start_dt.date().isoformat() != day:
                    rec["nd"] = 1  # séance après minuit
                if s["fmt"]:
                    rec["fmt"] = s["fmt"]
                if s["preview"]:
                    rec["ap"] = 1
                if s["booking"]:
                    rec["url"] = s["booking"]
                u = ugc_by_showing.get(s["ugcShowing"]) if s["ugcShowing"] else None
                film_start = None
                if u:
                    matched.add(u["showing"])
                    film_to_movie[u["film"]] = s["movie"]
                    f = uf.get(u["film"]) or {}
                    if u.get("version"):
                        rec["v"] = {"VOSTF": "VOST", "VFSTF": "VF-ST"}.get(u["version"], u["version"])
                        if u["version"].startswith("VO"):
                            rec["vo"] = True
                    if u.get("room"):
                        rec["room"] = u["room"]
                    if u.get("extra"):
                        rec["fmt"] = sorted(set(rec.get("fmt", []) + u["extra"]))
                    if u.get("end") and f.get("runtime"):
                        off = (to_min(u["end"]) - start_min - f["runtime"]) % 1440
                        if 0 <= off <= 45:
                            film_start = start_min + off
                            rec["end"] = u["end"]
                if film_start is None:
                    rec["f"] = hm(start_min + ads)
                    rec["est"] = 1
                else:
                    rec["f"] = hm(film_start)
                out.append(rec)
            # Séances UGC absentes d'Allociné (rare) : on les ajoute si le film est identifié
            for u in us:
                if u["showing"] in matched or u["film"] not in film_to_movie or not u.get("start"):
                    continue
                f = uf.get(u["film"]) or {}
                mid = film_to_movie[u["film"]]
                st = to_min(u["start"])
                rec = {"m": mid, "t": u["start"], "v": {"VOSTF": "VOST", "VFSTF": "VF-ST"}.get(u["version"], u["version"] or "?"),
                       "vo": (u["version"] or "").startswith("VO") or is_french_language(movies.get(mid, {})),
                       "url": f"{UGC}/reservationSeances.html?id={u['showing']}"}
                if u.get("room"):
                    rec["room"] = u["room"]
                if u.get("end") and f.get("runtime") and 0 <= (to_min(u["end"]) - st - f["runtime"]) % 1440 <= 45:
                    rec["f"] = hm(to_min(u["end"]) - f["runtime"])
                    rec["end"] = u["end"]
                else:
                    rec["f"] = hm(st + ads)
                    rec["est"] = 1
                out.append(rec)
            with lock:
                for fid, mid in film_to_movie.items():
                    f = uf.get(fid)
                    if f:
                        ugc_films[mid] = f
            out.sort(key=lambda r: (r.get("nd", 0), r["t"]))
            if out:
                result[cin["id"]][day] = out
            if n % 25 == 0:
                log(f"  {n}/{len(tasks)} ({time.time() - t0:.0f}s)")
    log(f"collecte terminée en {time.time() - t0:.0f}s, {len(movies)} films, {len(errors)} erreurs")
    for e in errors[:30]:
        log("  !", e)

    # Échecs Allociné : on reprend les séances publiées lors de la collecte précédente
    if failed and args.previous:
        base = args.previous.rstrip("/")
        try:
            prev_movies = fetch_json(f"{base}/movies.json")
        except Exception as e:
            log("données précédentes indisponibles :", e)
            prev_movies = None
        reused = 0
        prev_cache = {}
        for cid, day in sorted(failed):
            if prev_movies is None:
                break
            if cid not in prev_cache:
                try:
                    prev_cache[cid] = fetch_json(f"{base}/showtimes/{cid}.json").get("days", {})
                except Exception:
                    prev_cache[cid] = {}
            lst = prev_cache[cid].get(day)
            if not lst:
                continue
            lst = [r for r in lst if r["m"] in movies or r["m"] in prev_movies]
            for r in lst:
                if r["m"] not in movies:
                    movies[r["m"]] = prev_movies[r["m"]]
            result[cid][day] = lst
            reused += 1
        log(f"{reused}/{len(failed)} cinéma-jours en échec repris des données précédentes")

    # Fusion UGC -> films
    for mid, f in ugc_films.items():
        m = movies.get(mid)
        if not m:
            continue
        if f.get("rating"):
            m["ratings"]["ugc"] = f["rating"]
        if f.get("label") and f["label"] not in m["labels"]:
            m["labels"].insert(0, f["label"])
        if not m.get("runtime") and f.get("runtime"):
            m["runtime"] = f["runtime"]
        if not m["genres"] and f.get("kind"):
            m["genres"] = [g.strip() for g in f["kind"].split(",") if g.strip()]
        m["ugcUrl"] = f["url"]

    # Notes externes
    cache = load_cache(args.cache)
    if not args.no_external and movies:
        try:
            wikidata_imdb(movies, cache)
        except Exception as e:
            log("wikidata:", e)
        ids = cache.get("imdbIds", {})
        wanted = {ids[m] for m in movies if ids.get(m)}
        try:
            ratings = imdb_ratings(wanted)
        except Exception as e:
            log("imdb:", e)
            ratings = {}
        key = os.environ.get("OMDB_API_KEY")
        if key:
            omdb(sorted(wanted), cache, key)
        for mid, m in movies.items():
            tt = ids.get(mid)
            if not tt:
                continue
            m["imdbId"] = tt
            if tt in ratings:
                m["ratings"]["imdb"], m["ratings"]["imdbVotes"] = ratings[tt]
            o = cache.get("omdb", {}).get(tt) or {}
            if "imdb" not in m["ratings"] and o.get("imdb"):
                m["ratings"]["imdb"] = o["imdb"]
            if o.get("rt") is not None:
                m["ratings"]["rt"] = o["rt"]
            if o.get("metacritic") is not None:
                m["ratings"]["metacritic"] = o["metacritic"]
        log(f"notes IMDb : {sum(1 for m in movies.values() if 'imdb' in m['ratings'])}/{len(movies)} films ; "
            f"Rotten Tomatoes : {sum(1 for m in movies.values() if 'rt' in m['ratings'])}")
    os.makedirs(os.path.dirname(args.cache), exist_ok=True)
    with open(args.cache, "w") as f:
        json.dump(cache, f)

    # Écriture
    os.makedirs(os.path.join(args.out, "showtimes"), exist_ok=True)
    used = set()
    index_cinemas = []
    for c in cinemas:
        days_data = result[c["id"]]
        for lst in days_data.values():
            used.update(r["m"] for r in lst)
        with open(os.path.join(args.out, "showtimes", f"{c['id']}.json"), "w") as f:
            json.dump({"cinema": c["id"], "days": days_data}, f, ensure_ascii=False, separators=(",", ":"))
        index_cinemas.append({k: c[k] for k in ("id", "name", "city", "chain") if k in c} |
                             {"exact": bool(c.get("ugcId")), "days": sorted(days_data)})
    for m in movies.values():
        m["ratings"] = {k: v for k, v in m["ratings"].items() if v is not None}
    with open(os.path.join(args.out, "movies.json"), "w") as f:
        json.dump({k: v for k, v in movies.items() if k in used}, f, ensure_ascii=False, separators=(",", ":"))
    with open(os.path.join(args.out, "index.json"), "w") as f:
        json.dump({
            "generatedAt": dt.datetime.now(TZ).isoformat(timespec="seconds"),
            "default": cfg.get("default"),
            "days": days,
            "cinemas": index_cinemas,
            "errors": len(errors),
        }, f, ensure_ascii=False, indent=1)
    log(f"écrit dans {args.out}")
    # échec si la collecte n'a quasiment rien donné (évite de publier un site vide)
    if not any(result[c["id"]] for c in cinemas):
        sys.exit(1)


if __name__ == "__main__":
    main()
