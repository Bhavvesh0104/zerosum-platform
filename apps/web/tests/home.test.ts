import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import Privacy from "../src/Privacy";
import { Home } from "../src/Home";

const html = renderToStaticMarkup(createElement(Home, { arena: "Eden", select: () => {} }));

it("keeps the account requirements alongside their game modes", () => {
  expect(html).toContain("<h3>Ranked 1v1</h3><em>Account required</em>");
  expect(html).toContain("<h3>Unranked 1v1</h3><em>Account optional</em>");
});

it("explains scoreless timeouts and the three-round limit", () => {
  expect(html).toContain("A tied round gives neither player a point.");
  expect(html).toContain("After three rounds");
});

it("links the creator and each public repository once", () => {
  const github = "https://github.com/Bhavvesh0104";
  expect(html).toContain('id="about"');
  expect(html).toContain("About Me</h2>");
  expect(html).toContain("Bhavvesh Sharma");
  for (const [repo, label] of [["quarry-sql", "Quarry"], ["marl-dodgeball-sandbox", "Unity dodgeball sandbox"]]) {
    expect(html).toContain('href="' + github + '/' + repo + '" target="_blank" rel="noreferrer">' + label + '</a>');
  }
  expect(html).toContain("Punjab Engineering College, Chandigarh");
  for (const url of [
    github,
    "https://www.linkedin.com/in/bhavvesh-sharma-08b68333a/",
    github + "/zerosum-platform",
    github + "/zerosum-releases",
  ]) expect(html.split('href="' + url + '"')).toHaveLength(2);
});

it("provides separate project and personal email links", () => {
  for (const email of ["zerosumplatform@gmail.com", "bhavveshsharma@gmail.com"]) {
    expect(html).toContain('href="mailto:' + email + '">' + email + '</a>');
  }
});

it("includes the project email on the privacy page", () => {
  const privacy = renderToStaticMarkup(createElement(Privacy));
  expect(privacy).toContain('href="mailto:zerosumplatform@gmail.com"');
});

it("links the Windows label to the matching release asset", () => {
  expect(html).toContain("Download for Windows <small>(v0.1.2)</small>");
  expect(html.match(/Download for Windows/g)).toHaveLength(1);
  expect(html).toContain('href="https://github.com/Bhavvesh0104/zerosum-releases/releases/download/v0.1.2/ZeroSum-Win64-v0.1.2.zip"');
});

it("directs older players to the existing Windows download without a duplicate link", () => {
  expect(html).toContain("<strong>Patch v0.1.2 is live.</strong> Running an older build? Update now to keep playing.");
  expect(html.slice(html.indexOf("<aside"), html.indexOf("</aside>"))).not.toContain("href=");
  expect(html).toContain('aria-label="Dismiss release notice"');
  expect(html.indexOf("Dismiss release notice")).toBeLessThan(html.indexOf("Download for Windows"));
});
