// Fetch the YouTube thumbnail for every `video:` in the back catalogue, once,
// into static/back-catalogue/<entry>/videos/<id>.jpg. Run by hand after adding
// videos (`npm run thumbs -w @uke-o-ono/site`) and commit the images: the site
// serves them itself, so visitors never load anything from YouTube.
import { Buffer } from "node:buffer";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";

const site = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const content = path.join(site, "content/back-catalogue");

const exists = (file) =>
  stat(file).then(
    () => true,
    () => false,
  );

let fetched = 0;
for (const name of await readdir(content)) {
  if (!name.endsWith(".md")) continue;
  const slug = name.slice(0, -3);
  const dir = path.join(site, "static/back-catalogue", slug, "videos");
  const { data } = matter(await readFile(path.join(content, name), "utf8"));
  // mqdefault is 320x180, true 16:9 with no letterbox bars; oardefault is the
  // upright 9:16 frame YouTube makes for Shorts, which is what `videos` holds
  // unless marked `landscape`. Those show larger, so they take sddefault (640x480);
  // the page's 16:9 crop hides its letterbox bars.
  const thumbs = new Map([
    ...[...(data.setlist ?? []), ...(data.extras ?? [])].map((s) => [s.video, "mqdefault"]),
    ...(data.videos ?? []).map((v) => [v.video, v.landscape ? "sddefault" : "oardefault"]),
  ]);
  for (const [id, size] of thumbs) {
    if (!id) continue;
    const out = path.join(dir, `${id}.jpg`);
    if (await exists(out)) continue;
    const res = await fetch(`https://i.ytimg.com/vi/${id}/${size}.jpg`);
    if (!res.ok) throw new Error(`${slug}: no thumbnail for ${id} (HTTP ${res.status})`);
    await mkdir(dir, { recursive: true });
    await writeFile(out, Buffer.from(await res.arrayBuffer()));
    console.log(`${slug}: fetched ${id}`);
    fetched++;
  }
}
console.log(fetched ? `Fetched ${fetched} thumbnail(s).` : "All thumbnails present.");
