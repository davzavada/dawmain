import { csCZ } from "@clerk/localizations";

/**
 * Clerk's Czech texts, with the sign-up checkbox reworded: the terms are agreed to
 * (a contract), the privacy policy is only taken note of — the account's data rest
 * on the contract, not on a consent, so the checkbox must not read as one.
 */
export const LOCALIZATION = {
  ...csCZ,
  signUp: {
    ...csCZ.signUp,
    legalConsent: {
      ...csCZ.signUp?.legalConsent,
      checkbox: {
        ...csCZ.signUp?.legalConsent?.checkbox,
        label__termsOfServiceAndPrivacyPolicy:
          'Souhlasím s {{ termsOfServiceLink || link("Podmínkami užití") }} a beru na vědomí {{ privacyPolicyLink || link("Zásady ochrany osobních údajů") }}',
        label__onlyTermsOfService: 'Souhlasím s {{ termsOfServiceLink || link("Podmínkami užití") }}',
      },
    },
  },
};
