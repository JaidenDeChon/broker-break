import type { RuleMeaning } from "./reply-rules";

/**
 * What a company says in a language other than English, for the few answers
 * that matter most: it's deleted, there's nothing on file, it wants an ID, it
 * got the request. Read only when the English rules found nothing.
 *
 * Each rule looks at one sentence. All of `has` must be in it and none of
 * `not`, which holds the words that turn it around: "not", "as soon as", "will
 * be". Anything else stays unclear, and one more letter goes out instead.
 */
interface SentenceRule {
  id: string;
  meaning: RuleMeaning;
  has: RegExp[];
  not?: RegExp;
}

const DE_DATA = /daten|eintr[aä]g|datensatz|datensätze|profil/;
const DE_NOT = /\bnicht\b|\bkeine?n?\b|sobald|\bwenn\b|\bfalls\b|\bwerden wir\b|\bwird\b|\bsofern\b|\bob\b/;
const FR_DATA = /données|informations|fiche|profil/;
const FR_NOT = /\bpas\b|\bsi\b|dès que|\bseront\b|\bsera\b|\blorsque\b|\baprès\b/;
const ES_DATA = /datos|información|registro|perfil/;
const ES_NOT = /\bno\b|\bsi\b|\bcuando\b|\buna vez\b|\bserán\b|\bserá/;
const PT_DATA = /dados|informações|registo|registro|cadastro|perfil/;
const PT_NOT = /\bnão\b|\bse\b|\bquando\b|\bassim que\b|\bserão\b|\bserá/;
const IT_DATA = /\bdati\b|informazioni|profilo/;
const IT_NOT = /\bnon\b|\bse\b|\bquando\b|\bappena\b|\bsaranno\b|\bsarà|\bverranno\b/;
const NL_DATA = /gegevens|profiel/;
const NL_NOT = /\bniet\b|\bgeen\b|\bals\b|\bzodra\b|\bzullen\b|\bzal\b/;
const SV_DATA = /uppgifter|\bdata\b/;
const SV_NOT = /\binte\b|\binga\b|\bom\b|\bnär\b|\bkommer att\b/;

const RULES: readonly SentenceRule[] = [
  // Asking for an ID keeps a request open, so it's looked for before anything that closes one.
  {
    id: "de-id",
    meaning: "wants_id",
    has: [/personalausweis|ausweiskopie|kopie ihres ausweises/, /bitte|benötigen|senden/],
  },
  {
    id: "fr-id",
    meaning: "wants_id",
    has: [/pièce d'identité|carte d'identité/, /veuillez|merci de|besoin|fournir|joindre/],
  },
  {
    id: "es-id",
    meaning: "wants_id",
    has: [/\bdni\b|documento de identidad|copia de su documento/, /necesitamos|envíe|enviar|adjunt|aporte/],
  },
  {
    id: "pt-id",
    meaning: "wants_id",
    has: [/documento de identi|cartão de cidadão|cópia do (?:seu )?(?:rg|documento)/, /envi|precisamos|solicitamos/],
  },
  {
    id: "it-id",
    meaning: "wants_id",
    has: [/documento d'identità|carta d'identità/, /inviare|invii|allegare|necessari/],
  },
  {
    id: "nl-id",
    meaning: "wants_id",
    has: [/identiteitsbewijs|kopie van uw (?:id|paspoort)/, /stuur|sturen|nodig|verzoeken/],
  },
  { id: "tr-id", meaning: "wants_id", has: [/kimlik/, /gönder|ilet|ekle|gerek/] },
  { id: "zh-id", meaning: "wants_id", has: [/身份证|身分證|身份證/, /提供|提交|上传|上傳|发送|發送/] },

  {
    id: "de-none",
    meaning: "no_record",
    has: [/\bkeine\b/, DE_DATA, /gespeichert|gefunden|vorhanden|feststellen/, /ihnen|ihrer person|\bsie\b/],
    not: /\bwenn\b|\bfalls\b|\bmehr\b|\bohne\b|gelöscht/,
  },
  {
    id: "fr-none",
    meaning: "no_record",
    has: [/aucune (?:donnée|information)|ne (?:détenons|disposons|possédons) (?:d'|pas|aucune)/, /vous|votre/],
    not: /\bsi\b|\bsans\b/,
  },
  {
    id: "es-none",
    meaning: "no_record",
    has: [/no (?:tenemos|disponemos de|constan|figuran|hemos encontrado|existen)/, ES_DATA, /\bsu\b|\bsus\b|usted/],
    not: /\bsi\b|suficiente|\bmás\b/,
  },
  {
    id: "pt-none",
    meaning: "no_record",
    has: [/não (?:temos|possuímos|encontr|consta|localiz|existem)/, PT_DATA, /\bseus?\b|você|\bsi\b/],
    not: /\bse\b|suficiente|\bmais\b/,
  },
  {
    id: "it-none",
    meaning: "no_record",
    has: [/non (?:abbiamo|risult|deteniamo|sono presenti)/, IT_DATA, /\bsuoi\b|\blei\b|\bsua\b/],
    not: /\bse\b|sufficient|cancellat/,
  },
  {
    id: "nl-none",
    meaning: "no_record",
    has: [/\bgeen\b/, NL_DATA, /gevonden|\bvan u\b|over u/],
    not: /\bals\b|voldoende|\bmeer\b/,
  },
  { id: "sv-none", meaning: "no_record", has: [/\binga\b/, SV_DATA, /\bdig\b|om dig/], not: /\bom vi\b|längre/ },
  {
    id: "tr-none",
    meaning: "no_record",
    has: [/kişisel veri|kayıt|kaydınız/, /bulunmamaktadır|bulunamadı|bulunmuyor|yoktur/],
    not: /\beğer\b|yeterli/,
  },
  {
    id: "zh-none",
    meaning: "no_record",
    has: [/没有|沒有|未找到|未发现|未發現|並無|并无/, /您|你/, /信息|资料|資料|个人|個人|记录|紀錄/],
    not: /如果|如|若|足够|足夠|删除|刪除/,
  },

  { id: "de-done", meaning: "done", has: [DE_DATA, /gelöscht/, /\bhaben\b|\bwurden?\b|\bsind\b|\bist\b/], not: DE_NOT },
  { id: "fr-done", meaning: "done", has: [FR_DATA, /supprimé|effacé/, /avons|\bont été|\ba été/], not: FR_NOT },
  {
    id: "es-done",
    meaning: "done",
    has: [ES_DATA, /eliminado|suprimido|borrado/, /\bhemos\b|\bhan sido\b|\bha sido\b|se han\b/],
    not: ES_NOT,
  },
  {
    id: "pt-done",
    meaning: "done",
    has: [
      PT_DATA,
      /eliminad|apagad|excluíd|removid|eliminámos|apagámos|excluímos|removemos/,
      /\bforam\b|\bfoi\b|ámos\b|ímos\b|emos\b/,
    ],
    not: PT_NOT,
  },
  { id: "it-done", meaning: "done", has: [IT_DATA, /cancellat|eliminat/, /abbiamo|sono stati|è stato/], not: IT_NOT },
  { id: "nl-done", meaning: "done", has: [NL_DATA, /verwijderd|gewist/, /\bhebben\b|\bzijn\b/], not: NL_NOT },
  { id: "sv-done", meaning: "done", has: [SV_DATA, /raderat|raderats|tagit bort|tagits bort/, /\bhar\b/], not: SV_NOT },
  {
    id: "tr-done",
    meaning: "done",
    has: [/veri|kayıt|bilgi/, /silinmiştir|silindi|sildik|imha edil(?:di|miştir)/],
    not: /\beğer\b|silinmemiş|sonra/,
  },
  {
    id: "zh-done",
    meaning: "done",
    has: [/已/, /删除|刪除|移除/, /信息|资料|資料|数据|記錄|记录|紀錄/],
    not: /如果|若|未|无法|無法|不能|后|後/,
  },

  {
    id: "de-got",
    meaning: "received",
    has: [/anfrage|antrag|nachricht/, /erhalten|eingegangen|bearbeiten|bearbeitung/],
  },
  {
    id: "fr-got",
    meaning: "received",
    has: [/demande|message/, /bien reçu|avons reçu|bien été reçu|en cours de traitement/],
  },
  { id: "es-got", meaning: "received", has: [/solicitud|mensaje/, /hemos recibido|ha sido recibida|en trámite/] },
  { id: "pt-got", meaning: "received", has: [/pedido|solicitação|mensagem/, /recebemos|foi recebid|em análise/] },
  {
    id: "it-got",
    meaning: "received",
    has: [/richiesta|messaggio/, /abbiamo ricevuto|è stata ricevuta|in lavorazione/],
  },
  { id: "nl-got", meaning: "received", has: [/verzoek|bericht|aanvraag/, /ontvangen|in behandeling/] },
  { id: "sv-got", meaning: "received", has: [/begäran|ärende|meddelande/, /mottagit|fått|tagit emot/] },
  { id: "tr-got", meaning: "received", has: [/talebiniz|başvurunuz|mesajınız/, /ulaştı|alındı|alınmıştır|işleme/] },
  { id: "zh-got", meaning: "received", has: [/收到/, /请求|請求|邮件|郵件|来信|來信|申请|申請/] },
];

/** Where a sentence ends, Chinese included. */
const SENTENCE_END = /(?<=[.!?;。！？；])\s*/;

/** The first rule, in the order above, that some sentence of the reply fits. `flat` is in lower case. */
export function readOtherLanguages(flat: string): { meaning: RuleMeaning; rule: string } | undefined {
  // A question states nothing.
  const sentences = flat.split(SENTENCE_END).filter((s) => !/[?？]$/.test(s));
  const found = RULES.find((r) => sentences.some((s) => r.has.every((p) => p.test(s)) && !r.not?.test(s)));
  return found && { meaning: found.meaning, rule: found.id };
}
