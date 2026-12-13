"""生成应用图标：蓝紫渐变圆角方块 + 白色「百」"""
import os
from PIL import Image, ImageDraw, ImageFont

ROOT = r"C:\Users\Administrator\Documents\deepseek-harness\default-workspace\bjh-tool"
SIZE = 512
R = 96  # 圆角半径

# 渐变背景：左上偏亮蓝 → 右下深靛
top = (74, 125, 255)
bottom = (58, 72, 200)
grad = Image.new("RGB", (SIZE, SIZE), top)
gd = ImageDraw.Draw(grad)
for y in range(SIZE):
    t = y / (SIZE - 1)
    gd.line([(0, y), (SIZE, y)], fill=(
        int(top[0] + (bottom[0] - top[0]) * t),
        int(top[1] + (bottom[1] - top[1]) * t),
        int(top[2] + (bottom[2] - top[2]) * t),
    ))

# 圆角遮罩
mask = Image.new("L", (SIZE, SIZE), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, SIZE - 1, SIZE - 1], radius=R, fill=255)

img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
img.paste(grad, (0, 0), mask)

# 顶部加一层柔光，避免死板
gloss = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
gd2 = ImageDraw.Draw(gloss)
gd2.ellipse([-SIZE * 0.35, -SIZE * 0.75, SIZE * 1.35, SIZE * 0.5], fill=(255, 255, 255, 26))
img = Image.alpha_composite(img, Image.composite(gloss, Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0)), mask))

d = ImageDraw.Draw(img)

# 「百」字，用微软雅黑
font = None
for f in [r"C:\Windows\Fonts\msyhbd.ttc", r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\simhei.ttf"]:
    if os.path.exists(f):
        font = ImageFont.truetype(f, int(SIZE * 0.62))
        break
if font is None:
    raise SystemExit("找不到中文字体")

text = "百"
bbox = d.textbbox((0, 0), text, font=font)
tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
x = (SIZE - tw) / 2 - bbox[0]
y = (SIZE - th) / 2 - bbox[1] - SIZE * 0.015

# 轻微阴影让字更立体
d.text((x + 3, y + 4), text, font=font, fill=(10, 20, 60, 90))
d.text((x, y), text, font=font, fill=(255, 255, 255, 255))

img.save(os.path.join(ROOT, "ui", "icon.png"))

# 生成多尺寸 ICO
sizes = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)]
img.save(os.path.join(ROOT, "ui", "icon.ico"), sizes=sizes)
print("OK icon.png + icon.ico ->", os.path.join(ROOT, "ui"))
