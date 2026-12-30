# לוח ברזים: אפליקציית ווב למחשב ההשקיה

אפליקציית ווב (PWA) לשליטה במחשב ההשקיה דרך MQTT over WebSockets.
יש בה דף מזג אוויר (כשהמודול פעיל בבקר) ועוד חמישה דפים: ברזים, חיישנים (לחות ומפסקים), מים (ליטרים לפי יום ולפי ברז), תוכניות, ומערכת (שני דפים: הודעות, שנפתח ראשון, ופקודות לבקר).
היא מדברת עם הבקר באותם Topics ש־`src/Mqtt/Mqtt.cpp` משתמש בהם:

| כיוון | Topic | Payload |
|---|---|---|
| פקודה | `<device>/valves/set/tapNN` (שתי ספרות) | `ON` / `OFF` / `1`–`30` דקות |
| סטטוס | `<device>/valves/status/tapN` | `ON` / `OFF` |
| לחות | `<device>/sensors/moistureN` | ערך גולמי (בערך 700–2300) |
| מפסק | `<device>/sensors/switchN` | `1` / `0` |
| זרימה | `<device>/sensors/flow/tapN` | ליטרים של השקיה אחת |
| הודעה | `<device>/alert/` | טקסט |
| פקודה | `<device>/command/` | `restart`, `sendip`, `getpublicip`, `disalltaps`, `enalltaps`, `taplimits`, `notaplimits`, `dismail`, `dishal`, `disaddon`, `portforward`, ודישון: `fert:<0-9>`, `fertpause`, `fertresume`, `fertstop`, `fertreset`, `fertdisable` (חסימת המודול, לא בזמן דישון) (התשובה ב־`alert/`) |
| מחובר | `<device>/online/wifi`, `<device>/online/cell` | `1` / `0` עם retain. ה־`0` נשלח על ידי הברוקר (will) כשהחיבור נופל. |
| מצב הבקר | `<device>/state` | JSON עם retain, פירוט ב־`src/Mqtt/app_panel.cpp`: ברזים פתוחים, מושהים, אחוז הפחתה, קליטה, סוללה, גרסה |
| שמות ברזים | `<device>/names` | מערך JSON עם retain, השמות מדף הבקר `/hn`. שם שהוקלד בטלפון קודם לו. |
| פקודה | `<device>/command/` | `pause:NN`, `enable:NN`, `cut:NN:PP` (0–90), `deltap:D:NN`, `delday:D`, `getstate` |
| מזג אוויר | `<device>/weather` | JSON עם retain, פירוט ב־`src/Mqtt/weather_panel.cpp`: מזג האוויר עכשיו, תחזית לפי יום, קיצור ההשקיה לפי מזג האוויר, מצב הלמידה של חיישני הלחות והשקיות שבוטלו. הלשונית מופיעה רק כשמודול OpenWeather פעיל בבקר. |
| מוליכות קרקע | `<device>/ec`, `<device>/sensors/ecN` | JSON עם retain, פירוט ב־`src/AGLOBAL-H/ec.h`: ההגדרות (פועל, שמות וגבולות), וכל קריאה חדשה של חיישן 1–5. הדף, בתוך לשונית החיישנים, מופיע רק כשהמודול פועל. |
| מצב דישון | `<device>/fert/status` | JSON עם retain: `on`, `run`, `done`, `state`, `name`, `report`, `group`, `paused`, `manual`, `tank`, `tankMax`, `dis` (הקושחה מכירה את `fertdisable`). לשונית הדישון מופיעה רק כשהבקר מדווח עליו. |
| מסנן מים | `<device>/filter` | JSON עם retain, פירוט ב־`src/Filter/filter.cpp`: `m` (0 כבוי, 1 תזכורת, 2 שטיפה), `due`, `run`, `clog`, `l`/`sl` ליטרים/סף, `min`/`sh` דקות השקיה/סף בשעות, `dp`, `last`, `n`, `sec`. פקודות ב־`command/`: `filterclean`, `filterflush`, `filterstop`. הכרטיס בדף המים מופיע רק כשהמודול מופעל. |
| תוכניות בבקר | `<device>/jobs/1` … `<device>/jobs/7` | JSON עם retain, יום אחד בכל הודעה (1 = ראשון): `t` תוכניות לפי זמן `[ברז,התחלה,סיום,פתוח]`, `c` טיימרים `[ברז,התחלה,סיום,חזרות,שניות]`, `l` לפי ליטרים `[ברז,התחלה,ליטרים,נותרו,פתוח]`. זמנים בדקות מחצות. הבקר שולח יום כשהוא משתנה; הפקודה `getjobs` ב־`command/` שולחת את כולם שוב. |
| תוכנית בדקות | `<device>/programs/day` | `d1s5:00t2:20t3:5E` (מחליפה את היום) |
| תוכנית בליטרים | `<device>/programs/liters` | `d1s5:00t2:40E` (מתווספת ליום) |
| תוכנית לברז | `<device>/programs/tap` | `d1t2s05:00e05:30E` (עד 3 טווחים) |

יום 1 הוא ראשון. התוכניות מקבלות רק ברזים 1–9.

הבקר שולח חיישנים, זרימה והודעות בלי retain. שירות ה־recorder בשרת (`broker/recorder`) שומר חיישנים, זרימה והודעות, ושולח לאפליקציה סיכום ב־`history/<device>` (retained) בכל התחברות. בלי השירות, האפליקציה רואה רק מה שהגיע בזמן שהיא הייתה פתוחה.
היא שומרת אותם ב־localStorage של המכשיר.

`<device>` הוא מזהה קבוע של הבקר, לפי שבב הבקר (`IRR` ואחריו כתובת ה־MAC, למשל `IRR68FE710DA1B2`). הוא לא משתנה כששם הבקר משתנה. השם עצמו מגיע ב־`<device>/info` ומוצג בראש האפליקציה.

## קבצים
- `index.html`, `style.css`, `app.js`: האפליקציה ודף הברזים.
- `pages.js`: דפי החיישנים, המים, התוכניות והמערכת.
- `vendor/mqtt.min.js`: ספריית mqtt.js 5.10.1 (MIT).
- `manifest.webmanifest`, `sw.js`, `icons/`: התקנה למסך הבית ועבודה בלי רשת.

בקר עם קושחה ישנה לא שולח `online`, `state` ו־`names`. האפליקציה עובדת איתו כרגיל ומסתירה את האפשרויות שתלויות בהם.

## הרצה מקומית
```
python -m http.server 8765 --directory webapp
```
אחר כך לפתוח את http://127.0.0.1:8765. בהגדרות יש מצב הדגמה שעובד בלי ברוקר.

## קישור עם מזהה בקר
`https://<site>/?device=<subTopic>` ממלא את מזהה הבקר מראש. מתאים להדפסה כ־QR על הבקר.

## עדכון גרסה
כשמשנים קבצים, מעלים את `VERSION` ב־`sw.js`.
