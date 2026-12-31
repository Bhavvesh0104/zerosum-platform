import { useState, useEffect, useRef } from "react";
import { ArrowUpRight, Download, Play, Pause, X, ArrowLeft, ArrowRight } from "./Icons";

export const maps = ["Eden", "Monolith", "Nexus"];
const guns = ["MP7", "MP5", "AK-103", "M4A1"];
const github = "https://github.com/Bhavvesh0104";
const releases = github + "/zerosum-releases";
const platform = github + "/zerosum-platform";
const showcaseVersion = "cf43c0f5";

const repositories = [
  {
    name: "zerosum-platform",
    url: platform,
    description: "Fastify API for 2FA, matchmaking and ratings, with PostgreSQL, Valkey and a React UI.",
  },
  {
    name: "zerosum-releases",
    url: releases,
    description: "Windows builds and C++ networking documentation.",
  },
];

function About() {
  return <section className="about wrap" id="about" aria-labelledby="about-title" tabIndex={-1}>
    <div>
      <h2 id="about-title">About Me</h2>
      <p>
        I’m Bhavvesh Sharma, a Mathematics and Computing student at Punjab
        Engineering College, Chandigarh. Alongside ZeroSum, I built{" "}
        <a href={github + "/quarry-sql"} target="_blank" rel="noreferrer">Quarry</a>,
        a natural-language SQL workbench and MCP server, and trained agents for
        my <a href={github + "/marl-dodgeball-sandbox"} target="_blank" rel="noreferrer">Unity dodgeball sandbox</a>{" "}
        so you can compare PPO and behavioral cloning + PPO.
      </p>
      <div className="profiles">
        <a href="mailto:bhavveshsharma@gmail.com">bhavveshsharma@gmail.com</a>
        <a href={github} target="_blank" rel="noreferrer">GitHub <ArrowUpRight /></a>
        <a href="https://www.linkedin.com/in/bhavvesh-sharma-08b68333a/" target="_blank" rel="noreferrer">LinkedIn <ArrowUpRight /></a>
      </div>
    </div>
    <div className="project">
      <h3>Project &amp; source</h3>
      {repositories.map(({ name, url, description }) => (
        <div className="repository" key={name}>
          <a href={url} target="_blank" rel="noreferrer">{name} <ArrowUpRight /></a>
          <p>{description}</p>
        </div>
      ))}
      <address>
        Game feedback, bug reports and hardware benchmarks
        <a href="mailto:zerosumplatform@gmail.com">zerosumplatform@gmail.com</a>
      </address>
    </div>
  </section>;
}

const gun = (name: string) =>
  "/media/weapons/" + name.replace("-", "") + "/hero_still.webp";
export const still = (name: string) =>
  "/media/maps/" + name.toLowerCase() + "/hero_still.webp";

const dismissalKey = "zerosum.release.v0.1.3";

function ReleaseNotice() {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return typeof window !== "undefined" && window.sessionStorage.getItem(dismissalKey) === "1";
    } catch {
      return false;
    }
  });
  if (dismissed) return null;

  function dismiss() {
    setDismissed(true);
    try {
      window.sessionStorage.setItem(dismissalKey, "1");
    } catch {
      // Keep dismissal working when the browser blocks storage.
    }
  }

  return (
    <aside className="release-notice wrap" aria-label="Game update">
      <p>
        <strong>Patch v0.1.3 is live.</strong> Running an older build? Update now to keep playing.
      </p>
      <button type="button" aria-label="Dismiss release notice" onClick={dismiss}><X /></button>
    </aside>
  );
}

function MapFilm({ name }: { name: string }) {
  const film = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(true);
  useEffect(() => {
    // Some browsers defer attribute-only autoplay until the video scrolls into view.
    void film.current?.play().catch(() => setPaused(true));
  }, []);
  return (
    <figure className="landscape">
      <video
        ref={film}
        aria-label={name}
        autoPlay
        muted
        loop
        playsInline
        poster={still(name)}
        src={"/media/maps/" + name.toLowerCase() + "/showcase_preview.mp4"}
        onPlaying={() => setPaused(false)}
        onPause={() => setPaused(true)}
      />
      <figcaption>
        <h3>{name}</h3>
        <button
          aria-label={(paused ? "Play " : "Pause ") + name}
          onClick={() => {
            const video = film.current!;
            if (video.paused) void video.play().catch(() => setPaused(true));
            else video.pause();
          }}
        >
          {paused ? <Play /> : <Pause />}
        </button>
      </figcaption>
    </figure>
  );
}

function useRotation(initial: number, count: number, delay: number, running: boolean) {
  // A manual selection restarts this timer even if the same item is selected.
  const [slide, setSlide] = useState({ index: initial });
  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => setSlide({ index: (slide.index + 1) % count }), delay);
    return () => window.clearTimeout(timer);
  }, [slide, count, delay, running]);
  return [slide.index, (index: number) => setSlide({ index })] as const;
}

export function Home({
  arena,
  select,
}: {
  arena: string;
  select: (name: string) => void;
}) {
  const [watching, setWatching] = useState(false);
  const [paused, setPaused] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const running = !paused && !watching;
  const [w, weapon] = useRotation(0, guns.length, 3000, running);
  const [map, chooseMap] = useRotation(maps.indexOf(arena), maps.length, 5000, running);
  const activeMap = maps[map] ?? arena;
  const modal = useRef<HTMLDialogElement>(null);
  const showcase = useRef<HTMLVideoElement>(null);
  function skip(seconds: number) {
    const video = showcase.current;
    if (!video || !Number.isFinite(video.duration)) return;
    video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
  }
  function watch() {
    setWatching(true);
    modal.current?.showModal();
  }
  return (
    <>
      <section className="hero">
        <div className="hero-maps" aria-hidden="true">
          {maps.map(name => (
            <img key={name} src={still(name)} alt="" className={name === activeMap ? "active" : ""} />
          ))}
        </div>
        <ReleaseNotice />
        <div className="stage wrap">
          <div className="pitch">
            <h1 className="wordmark">ZeroSum</h1>
            <p>Competitive 1v1 first-person shooter</p>
            <div className="actions">
              <a
                className="primary"
                href={
                  releases + "/releases/download/v0.1.3/ZeroSum-Win64-v0.1.3.zip"
                }
              >
                <Download />
                Download for Windows <small>(v0.1.3)</small>
              </a>
              <button onClick={watch}>
                <Play fill="currentColor" />
                Watch Ranked Match Showcase
              </button>
            </div>
          </div>
          <img className="rifle" key={w} src={gun(guns[w]!)} alt={guns[w]!} />
          <div className="tabs" role="group" aria-label="Background map">
            {maps.map((name) => (
              <button
                key={name}
                aria-pressed={activeMap === name}
                onClick={() => { chooseMap(maps.indexOf(name)); select(name); }}
              >
                <img src={still(name)} alt="" />
                {name}
              </button>
            ))}
            <button className="rotation" aria-label={paused ? "Resume slideshow" : "Pause slideshow"}
              onClick={() => setPaused(!paused)}>
              {paused ? <Play /> : <Pause />}
            </button>
          </div>
        </div>
        <div className="rack wrap">
          <button
            aria-label="Previous weapon"
            onClick={() => weapon((w + 3) % 4)}
          >
            <ArrowLeft />
          </button>
          {guns.map((g, i) => (
            <button key={g} aria-pressed={i === w} onClick={() => weapon(i)}>
              <img src={gun(g)} alt="" />
              {g}
            </button>
          ))}
          <button aria-label="Next weapon" onClick={() => weapon((w + 1) % 4)}>
            <ArrowRight />
          </button>
        </div>
      </section>
      <section className="arenas wrap">
        <div className="modes">
          <h2>Game modes</h2>
          <div>
            <h3>Ranked 1v1</h3>
            <em>Account required</em>
            <p>
              Each round ends at 5 kills or 3:00. A tied round gives neither player a point.
              Win two rounds to finish early. After three rounds the higher score
              wins, and equal scores mean a draw.
              The game picks a random map and gives both players the same random
              loadout each round. Results update your rating, profile stats and
              leaderboard standing.
            </p>
          </div>
          <div>
            <h3>Unranked 1v1</h3>
            <em>Account optional</em>
            <p>
              Play as a guest or sign in. Host a custom lobby, find a game in
              the server browser or join with a 6-character code. As host, you
              can select a map and loadout, set the kill limit and adjust the
              timer. Unranked matches leave your rating and leaderboard standing
              unchanged.
            </p>
          </div>
        </div>
        <h2>Maps</h2>
        {maps.map((name) => (
          <MapFilm key={name} name={name} />
        ))}
      </section>
      <About />
      <dialog aria-label="Ranked match showcase"
        ref={modal}
        onKeyDown={(e) => {
          if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          skip(e.key === "ArrowLeft" ? -5 : 5);
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) modal.current?.close();
        }}
        onClose={() => setWatching(false)}
      >
        <button aria-label="Close video" onClick={() => modal.current?.close()}>
          <X />
        </button>
        {watching && (
          <video
            ref={showcase}
            poster="/media/Ranked_Match_Showcase.jpg?v=f80d8d72"
            controls
            playsInline
            autoPlay
          >
            <source src={`/media/ranked-showcase?v=${showcaseVersion}`} type="video/mp4" />
            <source src={`/media/Ranked_Match_Showcase.mp4?v=${showcaseVersion}`} type="video/mp4" />
          </video>
        )}
      </dialog>
    </>
  );
}
