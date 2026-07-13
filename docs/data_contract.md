# חוזה דאטה: train_stop_events

המערכת מצפה לקובץ CSV ברמת עצירה של רכבת. כל שורה היא רכבת מסוימת, בתאריך מסוים, בתחנה מסוימת.

## עמודות חובה

| Column | Type | Description |
| --- | --- | --- |
| `service_date` | date | תאריך שירות בפורמט `YYYY-MM-DD` |
| `train_id` | string | מזהה נסיעה יומי, עדיף ייחודי לתאריך |
| `train_number` | string | מספר רכבת, למשל `ICE 703` |
| `train_type` | string | `ICE`, `IC`, `EC`, `RE`, `RB`, `S` |
| `origin_station` | string | תחנת מוצא |
| `destination_station` | string | תחנת יעד |
| `station_id` | string | מזהה תחנה יציב |
| `station_name` | string | שם תחנה |
| `stop_sequence` | integer | סדר העצירה במסלול |
| `planned_arrival_time` | datetime | זמן הגעה מתוכנן |
| `actual_arrival_time` | datetime, nullable | זמן הגעה בפועל |
| `planned_departure_time` | datetime | זמן יציאה מתוכנן |
| `actual_departure_time` | datetime, nullable | זמן יציאה בפועל |
| `cancelled` | boolean/int | `1` אם העצירה או הנסיעה בוטלה |

## עמודות מומלצות

| Column | Type | Description |
| --- | --- | --- |
| `route_id` | string | מזהה route אם קיים |
| `platform_planned` | string | רציף מתוכנן |
| `platform_actual` | string | רציף בפועל |
| `operator` | string | מפעיל |
| `line_id` | string | מזהה קו אזורי אם קיים |
| `distance_from_origin_km` | numeric | מרחק מצטבר מהמוצא |
| `segment_id` | string | מזהה מקטע קודם לתחנה |

## עמודות שמחושבות על ידי הקוד

| Column | Meaning |
| --- | --- |
| `arrival_delay_min` | הפרש בדקות בין הגעה בפועל להגעה מתוכננת |
| `departure_delay_min` | הפרש בדקות בין יציאה בפועל ליציאה מתוכננת |
| `delay_5` | איחור של 5 דקות ומעלה |
| `delay_15` | איחור של 15 דקות ומעלה |
| `delay_30` | איחור של 30 דקות ומעלה |
| `route_key` | `origin_station -> destination_station` |
| `event_time` | זמן הייחוס המרכזי לחיזוי, לרוב planned arrival |
| `hour_bucket` | חלון זמן: night, morning_peak, midday, evening_peak, late |

## חוזה לקובץ חיזוי עתידי

קובץ חיזוי עתידי לא צריך לכלול `actual_*` או targets. הוא כן צריך לכלול:

- `service_date`
- `train_id`
- `train_number`
- `train_type`
- `origin_station`
- `destination_station`
- `station_id`
- `station_name`
- `stop_sequence`
- `planned_arrival_time`
- `planned_departure_time`

אם יש לך תחזית מזג אוויר, עבודות או שיבושים, הוסף אותן כעמודות נוספות. הקוד הנוכחי ישאיר אותן בדאטה, והשלב הבא הוא להכניס אותן למודל מתקדם.
