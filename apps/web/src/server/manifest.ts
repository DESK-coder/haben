import type { Marke } from "./betreiber-verzeichnis.ts";
import standard from "./manifest.json";

export function manifest({ produktname, icon, maskierbar, symbol }: Marke) {
  const eigeneIcons = [
    ...(icon ? [{ src: icon, sizes: "512x512", type: "image/png" }] : []),
    ...(maskierbar ? [{ src: maskierbar, sizes: "512x512", type: "image/png", purpose: "maskable" }] : []),
    ...(symbol ? [{ src: symbol, sizes: "any", type: "image/svg+xml" }] : []),
  ];
  return Response.json(
    {
      ...standard,
      ...(produktname ? { name: produktname, short_name: produktname } : {}),
      icons: eigeneIcons.length ? eigeneIcons : standard.icons,
    },
    { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "no-cache" } },
  );
}
