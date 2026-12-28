"""在真实 RGB 上提取最大单色连通域。输入为渲染结果，完全不需要目标坐标。"""
import numpy as np


def largest_object(rgb, color):
    channel = ('red', 'green', 'blue').index(color)
    image = rgb.astype(np.int16, copy=False)
    primary = image[..., channel]
    other = np.maximum(image[..., (channel + 1) % 3], image[..., (channel + 2) % 3])
    mask = (primary >= 75) & (primary - other >= 40) & (primary * 3 >= other * 4)
    height, width = mask.shape
    # 横向区间相交代表四邻接。仅维护游程，避免整幅像素的 Python 逐点搜索。
    ys, xs = np.nonzero(np.diff(mask, axis=1, prepend=False, append=False))
    if not len(xs):
        return None, 0.
    labels = []
    counts = []
    moments = []

    def root(n):
        while n != labels[n]:
            labels[n] = labels[labels[n]]
            n = labels[n]
        return n

    row = -2
    current = []
    prev = []
    for y, start, end in zip(ys[::2].tolist(), xs[::2].tolist(), xs[1::2].tolist()):
        if y != row:
            prev = current if row + 1 == y else []
            current, first, row = [], 0, y
        while first < len(prev) and prev[first][1] <= start:
            first += 1
        i = first
        part = None
        while i < len(prev) and prev[i][0] < end:
            parent = root(prev[i][2])
            if part is None:
                part = parent
            elif part != parent:
                labels[parent] = part
                counts[part] += counts[parent]
                moments[part] += moments[parent]
                counts[parent] = 0
            i += 1
        if part is None:
            part = len(labels)
            labels.append(part)
            counts.append(0)
            moments.append(0)
        current.append((start, end, part))
        counts[part] += end - start
        # 二倍像素中心坐标和，含半像素偏移。
        moments[part] += (end - start) * (start + end)

    best = max(range(len(counts)), key=counts.__getitem__)
    count = counts[best]
    if count < 9:
        return None, 0.
    return moments[best] / (count * width) - 1., count / (width * height)
