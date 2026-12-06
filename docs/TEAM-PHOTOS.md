# Карточки команды: фото как есть, без обрезки

Карточки на `/about.html` собираются из исходных фотографий
`C:\Users\nice\Pictures\team\1…9.png` — **со своим фоном**, без подложек.
Рамка у всех одна — **2:3 (800×1200)**, поэтому в сетке нет «лесенки».

## Как собирается кадр

1. фото масштабируется «по площади» (cover) до 800×1200;
2. окно кадрирования считается по альфе вырезки (`_cutout_full\N.png`): голова
   остаётся в кадре всегда, по горизонтали окно центрируется по человеку;
   подрезаются только фон и, если кадр вытянутый, низ (руки/подол);
3. сохраняется webp q84 — никаких подложек, полей и рамок.

## Запуск

```powershell
$py = 'E:\AI\ComfyUI_windows_portable\python_embeded\python.exe'
cd C:\Users\nice\Desktop\moy-dom\src
& $py tools\team_bg.py compose --all    # собрать все карточки
& $py tools\team_bg.py compose 4        # только №4
& $py tools\team_bg.py preview          # контактный лист _preview\sheet.jpg
```

## Что где лежит

```
src\images\team\
├─ 1.webp … 9.webp     готовые карточки — их и видит сайт
├─ _preview\           контроль: N.jpg, sheet.jpg, скриншоты страниц
├─ _bg\N.png           AI-фоны (архив, в карточках не используются)
├─ _cutout_full\N.png  вырезки людей (архив, для варианта «человек на фоне»)
└─ _orig\N.webp        старые квадратные кадры (архив)
```

Рабочие папки (`_cutout`, `_cutout_full`, `_bg`, `_orig`, `_preview`) в сборку
**не попадают** — см. `SKIP_DIRS` в `tools/build.js`.

## Архивные режимы (в карточках не используются)

```powershell
& $py tools\team_bg.py cut --all     # вырезать людей rembg (isnet-general-use)
& $py tools\team_bg.py gen --all     # AI-фоны через ComfyUI + Z-Image Turbo
```

Генерация фонов — **строго по одной**: bf16 занимает 11.7 ГБ из 12.8 ГБ VRAM,
пачка задач в очереди роняет драйвер (чёрный экран). Скрипт ждёт пустую очередь
`/queue` и при нехватке памяти повторяет в `fp8_e4m3fn`.

## Публикация

```powershell
node tools\build.js --publish   # соберёт dist и разложит в site\
git -C ..\site status --short   # затем коммит/пуш из GitHub Desktop
```
