// Fixed, human-written messages. Used when the AI is down, when an AI reply fails the guard,
// and for the only message that may contain a visit time (sent by the dispatcher action).
// Languages beyond these four fall back to English.

export const EMERGENCY_LINE = '+971 4 000 0000'; // fictional, from service_policy.md

type Lang = 'en' | 'ar' | 'hi' | 'ur';
type Key = 'ack' | 'safety' | 'unclear_audio' | 'desk_closed' | 'no_problem';

const T: Record<Key, Record<Lang, string>> = {
  ack: {
    en: 'Thank you, we have received your message. A member of our service team will contact you to confirm the next steps.',
    ar: 'شكراً لك، استلمنا رسالتك. سيتواصل معك أحد أعضاء فريق الخدمة لتأكيد الخطوات التالية.',
    hi: 'धन्यवाद, हमें आपका संदेश मिल गया है। हमारी सर्विस टीम का एक सदस्य अगले कदम की पुष्टि के लिए आपसे संपर्क करेगा।',
    ur: 'شکریہ، ہمیں آپ کا پیغام مل گیا ہے۔ ہماری سروس ٹیم کا ایک رکن اگلے اقدامات کی تصدیق کے لیے آپ سے رابطہ کرے گا۔',
  },
  safety: {
    en: `For your safety: only if it is safe to do so, switch the equipment off at the isolator, keep people away, and call our emergency line ${EMERGENCY_LINE}. We have passed this to our team as an emergency.`,
    ar: `من أجل سلامتك: فقط إذا كان ذلك آمناً، أطفئ الجهاز من مفتاح العزل، وأبعد الأشخاص عن المكان، واتصل بخط الطوارئ ${EMERGENCY_LINE}. لقد أحلنا الأمر إلى فريقنا كحالة طارئة.`,
    hi: `आपकी सुरक्षा के लिए: केवल अगर ऐसा करना सुरक्षित हो, तो उपकरण को आइसोलेटर से बंद करें, लोगों को दूर रखें, और हमारी इमरजेंसी लाइन ${EMERGENCY_LINE} पर कॉल करें। हमने इसे इमरजेंसी के रूप में अपनी टीम को भेज दिया है।`,
    ur: `آپ کی حفاظت کے لیے: صرف اگر ایسا کرنا محفوظ ہو تو آلے کو آئسولیٹر سے بند کریں، لوگوں کو دور رکھیں، اور ہماری ایمرجنسی لائن ${EMERGENCY_LINE} پر کال کریں۔ ہم نے اسے ایمرجنسی کے طور پر اپنی ٹیم کو بھیج دیا ہے۔`,
  },
  unclear_audio: {
    en: 'Sorry, we could not understand your voice note. Could you please type the problem, or send the voice note again?',
    ar: 'عذراً، لم نتمكن من فهم الرسالة الصوتية. هل يمكنك كتابة المشكلة أو إرسال الرسالة الصوتية مرة أخرى؟',
    hi: 'माफ़ कीजिए, हम आपका वॉइस नोट समझ नहीं पाए। क्या आप समस्या लिखकर भेज सकते हैं, या वॉइस नोट दोबारा भेज सकते हैं?',
    ur: 'معذرت، ہم آپ کا وائس نوٹ سمجھ نہیں سکے۔ کیا آپ مسئلہ لکھ کر بھیج سکتے ہیں، یا وائس نوٹ دوبارہ بھیج سکتے ہیں؟',
  },
  no_problem: {
    en: 'We can only help with service requests for your cooling or refrigeration equipment. Please tell us what is wrong with the machine (what is happening and any error code on the display), and we will log it.',
    ar: 'يمكننا المساعدة فقط في طلبات الصيانة لأجهزة التبريد أو التكييف لديكم. يرجى إخبارنا بالمشكلة في الجهاز (ماذا يحدث وأي رمز خطأ يظهر على الشاشة)، وسنقوم بتسجيلها.',
    hi: 'हम केवल आपके कूलिंग या रेफ्रिजरेशन उपकरण के सर्विस अनुरोधों में मदद कर सकते हैं। कृपया बताएं कि मशीन में क्या खराबी है (क्या हो रहा है और डिस्प्ले पर कोई एरर कोड), हम इसे दर्ज कर लेंगे।',
    ur: 'ہم صرف آپ کے کولنگ یا ریفریجریشن آلات کی سروس درخواستوں میں مدد کر سکتے ہیں۔ براہ کرم بتائیں کہ مشین میں کیا خرابی ہے (کیا ہو رہا ہے اور ڈسپلے پر کوئی ایرر کوڈ)، ہم اسے درج کر لیں گے۔',
  },
  desk_closed: {
    en: 'Our dispatch desk is closed right now (Mon-Fri 08:00-17:00 Dubai time); the team will reply when it opens.',
    ar: 'مكتب الجدولة مغلق الآن (من الاثنين إلى الجمعة 08:00-17:00 بتوقيت دبي)، وسيرد عليك الفريق عند فتحه.',
    hi: 'हमारा डिस्पैच डेस्क अभी बंद है (सोम-शुक्र 08:00-17:00 दुबई समय); डेस्क खुलने पर टीम जवाब देगी।',
    ur: 'ہمارا ڈسپیچ ڈیسک ابھی بند ہے (پیر تا جمعہ 08:00-17:00 دبئی وقت)؛ ڈیسک کھلنے پر ٹیم جواب دے گی۔',
  },
};

const VISIT: Record<Lang, (time: string, ref: string) => string> = {
  en: (t, r) => `Your service visit is confirmed for ${t}. Reference: ${r}. If anything changes, please reply here.`,
  ar: (t, r) => `تم تأكيد زيارة الصيانة في ${t}. الرقم المرجعي: ${r}. إذا تغيّر أي شيء، يرجى الرد هنا.`,
  hi: (t, r) => `आपकी सर्विस विज़िट ${t} के लिए पक्की हो गई है। रेफ़रेंस: ${r}। अगर कुछ बदले तो कृपया यहीं जवाब दें।`,
  ur: (t, r) => `آپ کی سروس وزٹ ${t} کے لیے کنفرم ہو گئی ہے۔ ریفرنس: ${r}۔ اگر کچھ بدلے تو براہ کرم یہیں جواب دیں۔`,
};

const asLang = (lang: string): Lang => (['en', 'ar', 'hi', 'ur'].includes(lang) ? (lang as Lang) : 'en');

export const template = (key: Key, lang: string) => T[key][asLang(lang)];
export const visitConfirmed = (lang: string, time: string, ref: string) => VISIT[asLang(lang)](time, ref);

/** Script-based guess, used only when the AI could not tell us the language. */
export function guessLanguage(text: string): string {
  if (/[ऀ-ॿ]/.test(text)) return 'hi';
  if (/[؀-ۿ]/.test(text)) return /[ٹڈڑںےۓہھگکپچژ]/.test(text) ? 'ur' : 'ar';
  return 'en';
}
