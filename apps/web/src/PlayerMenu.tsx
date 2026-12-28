import { useEffect, useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import type { Client } from "./api";
import { ChevronDown } from "./Icons";

type Props = {
  player: NonNullable<ReturnType<Client["player"]>>;
  logout: () => void;
  leaving: boolean;
};

export function PlayerMenu({ player, logout, leaving }: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { key } = useLocation();
  const profile = "/players/" + player.id;

  useEffect(() => setOpen(false), [key]);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector("a")?.focus();
    function outside(event: PointerEvent) {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false);
    }
    function resize() { setOpen(false); }
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", resize);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", resize);
    };
  }, [open]);

  const identity = <>
    <span className="initial" aria-hidden="true">{player.username.charAt(0).toUpperCase()}</span>
    <span className="player-name">{player.username}</span>
    <span className="points">{player.eloRating} PTS</span>
  </>;
  function actions(desktop: boolean) {
    const role = desktop ? "menuitem" : undefined;
    return <>
      <NavLink role={role} to={profile}>My Stats</NavLink>
      <NavLink role={role} to="/account">Account &amp; Security</NavLink>
      <button role={role} disabled={leaving} onClick={logout}>Log out</button>
    </>;
  }
  return <>
    <div className="player-control" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }} onKeyDown={event => {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      const items = Array.from(menu.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'));
      const index = items.indexOf(document.activeElement as HTMLElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }}>
      <Link className="identity" to={profile} title="My Stats">{identity}</Link>
      <button ref={trigger} className="player-trigger" aria-label="Player menu"
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? "player-options" : undefined}
        onClick={() => setOpen(!open)}><ChevronDown /></button>
      {open && <div ref={menu} id="player-options" role="menu" aria-label="Player menu"
        className="player-actions" onClick={() => setOpen(false)}>
        {actions(true)}
      </div>}
    </div>
    <div className="drawer-player">
      <div className="identity">{identity}</div>
      <div className="player-actions">{actions(false)}</div>
    </div>
  </>;
}
