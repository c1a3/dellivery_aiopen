import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();
import { ensureBrandDefaults, syncOpenNdrsFromTms } from "../src/lib/service";

async function main() {
  await ensureBrandDefaults();
  console.log("Seeded default per-brand policies (10 brands).");

  if (process.env.TMS_API_KEY) {
    const res = await syncOpenNdrsFromTms({ limit: 15, maxPages: 1 });
    console.log(`Synced ${res.fetched} open NDR(s) from TMS (${res.created} new chats).`);
  } else {
    console.log("Skipping TMS sync (TMS_API_KEY not set).");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
