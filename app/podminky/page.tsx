import { siteTexts } from "@/src/content/store";
import { LegalPage } from "../_ui/legal";

export const metadata = {
  title: "Podmínky užití - Dawmain",
  description:
    "Dawmain je zdarma a nekomerčně. Co to znamená, co od služby čekat a jaká pravidla platí pro Vlastní soubory a Zotero.",
};

/** Static: the texts are read at build and after an admin saves them (never per visit). */
export default async function Podminky() {
  const texts = await siteTexts();
  return (
    <LegalPage title="Podmínky užití" effective={texts["legal.effective"]} source={texts["legal.terms"]}>
      <div className="rounded-xl border bg-muted/40 px-5 py-4 text-sm">
        <p className="font-medium">Díky a ať to šlape :)</p>
        <p className="text-muted-foreground">David Závada</p>
      </div>
    </LegalPage>
  );
}
