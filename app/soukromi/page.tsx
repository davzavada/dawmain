import { siteTexts } from "@/src/content/store";
import { LegalPage } from "../_ui/legal";

export const metadata = {
  title: "Zásady ochrany osobních údajů - Dawmain",
  description: "Jaké osobní údaje Dawmain zpracovává, proč, jak dlouho a jaká máte práva.",
};

/** Static: the texts are read at build and after an admin saves them (never per visit). */
export default async function Soukromi() {
  const texts = await siteTexts();
  return <LegalPage title="Zásady ochrany osobních údajů" effective={texts["legal.effective"]} source={texts["legal.privacy"]} />;
}
