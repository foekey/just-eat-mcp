// Help centre pages are behind bot protection, so this is a curated index of the
// real help-centre links seen on just-eat.co.uk plus plain-language guidance.
import { SITE } from "./client.js";

export const HELP_TOPICS = [
  {
    topic: "How do I order?",
    url: `${SITE}/help/article/203097401/`,
    keywords: "order ordering place basket checkout how start",
    summary: "Enter your postcode, pick a restaurant, add items to the basket, choose delivery or collection and a time, then pay at checkout.",
  },
  {
    topic: "Using Just Eat (getting started)",
    url: `${SITE}/help/section/201054682/how-do-i-use-this-just-eat-thing`,
    keywords: "use app website account basics postcode collection delivery",
    summary: "Basics: finding restaurants, collection vs delivery, scheduling, the app.",
  },
  {
    topic: "Help with an order (missing, wrong, late, cancel, refund)",
    url: `${SITE}/help/section/201015441/i-need-help-with-my-order`,
    keywords: "missing wrong late cold never arrived cancel refund problem complaint driver order issue",
    summary: "Open the order in Your orders and use 'Get help'. Report missing/wrong items or lateness there; refunds go to the original payment method or as account credit.",
  },
  {
    topic: "How do I cancel my order?",
    url: `${SITE}/help/article/115001013649/how-do-i-cancel-my-order/`,
    keywords: "cancel cancellation stop order refund mistake",
    summary: "Open the active order and look under 'Can we help with anything?' for the cancel option. It's only there before the restaurant starts preparing it; within about 5 minutes is usually a full refund, and later cancellations can be charged.",
  },
  {
    topic: "How can I change my order?",
    url: `${SITE}/help/article/203097921/how-can-i-change-my-order`,
    keywords: "change edit amend address item order wrong",
    summary: "Changes depend on whether the restaurant has accepted the order; otherwise contact the restaurant or support.",
  },
  {
    topic: "Payment and vouchers",
    url: `${SITE}/help/section/201054692/i-need-help-with-payment-and-vouchers`,
    keywords: "payment card paypal apple google pay cash voucher code discount gift card charged twice declined credit",
    summary: "Accepted payments, voucher/promo codes, gift cards, account credit, and charges you don't recognise.",
  },
  {
    topic: "Managing your account",
    url: `${SITE}/help/article/203097431/how-do-i-manage-my-account`,
    keywords: "account password email phone address delete details login",
    summary: "Change your details, password, saved addresses and contact preferences, or delete your account.",
  },
  {
    topic: "Something else",
    url: `${SITE}/help/other-questions`,
    keywords: "other contact support chat question feedback",
    summary: "General questions and ways to contact customer support.",
  },
  {
    topic: "Redeem a gift card / voucher",
    url: `${SITE}/help/section/201054692/i-need-help-with-payment-and-vouchers`,
    keywords: "gift card redeem voucher",
    summary: "Gift cards add account credit; voucher codes are entered at checkout.",
  },
  {
    topic: "Stamp cards",
    url: `${SITE}/stamp-cards`,
    keywords: "stamp card stampcard loyalty reward",
    summary: "Order from participating restaurants to collect stamps; a full card gives money off a future order there.",
  },
];

export function searchHelp(q) {
  const words = q.toLowerCase().split(/\W+/).filter(Boolean);
  const scored = HELP_TOPICS.map((t) => {
    const hay = `${t.topic} ${t.keywords} ${t.summary}`.toLowerCase();
    return { t, score: words.filter((w) => hay.includes(w)).length };
  })
    .filter((x) => x.score)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.t);
  return scored.length ? scored : HELP_TOPICS;
}
