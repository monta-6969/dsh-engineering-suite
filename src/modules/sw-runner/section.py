"""One request per process. Use the frozen analysis reader, section and B-rep diff."""
import json
import math
import sys
from pathlib import Path
from itertools import combinations

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'sw/server/analysis'))
import worker as w
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common
from OCP.TopAbs import TopAbs_SOLID
from PIL import Image, ImageDraw


def solids(shape):
    it = w.TopExp_Explorer(shape, TopAbs_SOLID)
    while it.More():
        yield it.Current()
        it.Next()


def box(shape):
    b = w.Bnd_Box()
    w.BRepBndLib.AddOptimal_s(shape, b, False, False)
    return b


def properties(shape):
    props = w.GProp_GProps()
    w.BRepGProp.VolumeProperties_s(shape, props, 1e-8)
    return props


def volume(shape):
    return properties(shape).Mass()


def signature(body):
    props = properties(body)
    c, b = props.CentreOfMass(), box(body)
    coords = [v for point in (c, b.CornerMin(), b.CornerMax()) for v in (point.X(), point.Y(), point.Z())]
    return [round(props.Mass(), 6), *[round(v, 6) for v in coords]]


def info(file, shape, bodies):
    if not bodies:
        raise ValueError('STEP contains no solids')
    bounds = box(shape)
    limits = [c for pt in (bounds.CornerMin(), bounds.CornerMax()) for c in (pt.X(), pt.Y(), pt.Z())]
    return dict(path=file, solids=len(bodies), bboxMm=list(limits), volumeMm3=sum(map(volume, bodies)))


def section(q):
    index = 'XYZ'.index(q['axis'].upper())
    normal = [float(i == index) for i in range(3)]
    origin = [v * q['at'] for v in normal]
    data = w.op_step_section(dict(path=q['path'], normal=normal, origin=origin, deflection=.08))
    lines = [edge['points'] for edge in data['loops']]
    if not lines:
        raise ValueError('Empty section at ' + str(origin))
    xs, ys = zip(*(pt for line in lines for pt in line))
    cx, cy = (max(xs)+min(xs))/2, (max(ys)+min(ys))/2
    scale = 1390 / max(max(xs)-min(xs), max(ys)-min(ys), .001)
    image = Image.new('RGB', (1536, 1536), 'white')
    draw = ImageDraw.Draw(image)
    for line in lines:
        draw.line([(768+(x-cx)*scale, 775-(y-cy)*scale) for x, y in line], fill='#152e4d', width=3)
    draw.text((30, 16), f"{q['axis']} = {q['at']} mm   |   {len(lines)} edges", fill='#124566', font_size=28)
    image.save(q['image'])
    return dict(image=q['image'], edges=len(lines), u=data['u'], v=data['v'], origin=origin, lengthMm=data['totalLength'])


def analyze(q):
    shape = w.read_step(q['path'])
    bodies = list(solids(shape))
    result = info(q['path'], shape, bodies)
    if q['action'] == 'section':
        result.update(section(q))
    elif q['action'] == 'clash':
        boxes, hits = list(map(box, bodies)), []
        for i, j in combinations(range(len(bodies)), 2):
            if boxes[i].IsOut(boxes[j]):
                continue
            common = BRepAlgoAPI_Common(bodies[i], bodies[j])
            if not common.IsDone():
                raise ValueError(f'Common failed on solids {i+1}, {j+1}')
            v = sum(volume(s) for s in solids(common.Shape()))
            if v > 1e-7:
                hits.append(dict(pair=[i+1, j+1], volumeMm3=v))
        result.update(count=len(hits), pairs=hits, volumeInterferenceMm3=sum(h['volumeMm3'] for h in hits))
    elif q['action'] == 'diff':
        other = w.read_step(q['other'])
        other_bodies = list(solids(other))
        b = info(q['other'], other, other_bodies)
        d = w.op_step_diff(dict(a=q['path'], b=q['other']))
        deltas = [v-u for u, v in zip(result['bboxMm'], b['bboxMm'])]
        # A part may move inside an unchanged assembly envelope.
        left, right = (sorted(map(signature, shapes)) for shapes in (bodies, other_bodies))
        changes = []
        for i, (a1, b1) in enumerate(zip(left, right), 1):
            if abs(a1[0]-b1[0]) > 1e-4 or any(abs(x-y) > .01 for x, y in zip(a1[1:], b1[1:])):
                changes.append(dict(rank=i, aVolume=a1[0], bVolume=b1[0], aCenterMm=a1[1:4], bCenterMm=b1[1:4],
                                    aBoxMm=a1[4:], bBoxMm=b1[4:]))
        same = d['equal'] and len(left) == len(right) and not changes and max(map(abs, deltas)) <= .01
        result.update(other=b, bboxDeltaMm=deltas, volumeDeltaMm3=b['volumeMm3']-result['volumeMm3'],
                      differences=[{k:v for k,v in row.items() if k!='nextObservation'} for row in d['items']],
                      solidChanges=changes, equalMetrics=same, tolerances=d['tolerances'])
    elif q['action'] != 'info':
        raise ValueError('Unknown STEP action')
    return result


def normalize_zeros(value):
    # Resident hosts may still parse this JSON without a JS reviver.
    if isinstance(value, dict):
        return {k: normalize_zeros(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [normalize_zeros(v) for v in value]
    return 0.0 if isinstance(value, float) and value == 0 else value


if __name__ == '__main__':
    result = analyze(json.loads(Path('section.json').read_text(encoding='utf-8')))
    print(json.dumps(normalize_zeros(result), allow_nan=False))
