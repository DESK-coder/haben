import { vorschau } from "./konflikte.ts";
import { bericht, nummern } from "./warteschlange.ts";

const folge = nummern(process.env.MIGRATIONSFOLGE);
const pause = nummern(process.env.MIGRATIONSPAUSE);
const { stand, prs } = vorschau();
console.log(bericht(prs, stand, folge, pause));
