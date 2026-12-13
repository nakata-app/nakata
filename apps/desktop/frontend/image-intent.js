const IMAGE_WORDS = String.raw`(?:\b(?:images?|photos?|photographs?|pictures?|visual references?)\b|görsel\w*|fotoğraf\w*|fotolar?\w*|resim\w*)`;
const IMAGE_ACTIONS = String.raw`(?:\b(?:show|display|find|search(?:\s+for)?|fetch|get|bring|include|attach|provide|send)\b|(?:^|[\s,;:])(?:göster\w*|bul\w*|ara\w*|getir\w*|ekle\w*|paylaş\w*|sun\w*|listele\w*|görmek\s+istiyorum|görebilir\s+misin))`;
const IMAGE_REQUEST = new RegExp(`(?:${IMAGE_ACTIONS}.{0,70}${IMAGE_WORDS}|${IMAGE_WORDS}.{0,70}${IMAGE_ACTIONS})`, "i");
const IMAGE_NEGATION = /\b(?:no|without|don't|do not|not|avoid|skip)\b.{0,80}\b(?:images?|photos?|photographs?|pictures?|visual references?)\b|(?:görsel\w*|fotoğraf\w*|resim\w*).{0,80}(?:istemiyorum|istemem|ekleme|kullanma|verme|gösterme|bulma|arama|olmasın|yapma|üretme)/i;

export function wantsExplicitImageResults(input) {
  const latestUser = Array.isArray(input)
    ? input.filter((message) => message?.role === "user").slice(-1)[0]?.text
    : input;
  const text = String(latestUser ?? "").slice(-1000);
  return IMAGE_REQUEST.test(text) && !IMAGE_NEGATION.test(text);
}
