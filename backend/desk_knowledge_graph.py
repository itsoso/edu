"""中考数学前驱知识图谱（36 节点 DAG）与 FIRe 分层隐式间隔复习引擎.

核心理念：
1. 跨年级前驱漏洞溯源（借鉴讯飞精准学 + Math Academy 前驱图谱）：
   初三综合压轴题（如二次函数动点、圆综合证明）卡壳，根因往往在初一/初二的前驱节点
   （如去括号符号变形、判别式与韦达定理、相似 A/8 字型、中位线与全等构造）。
2. FIRe（Fractional Implicit Repetition，分层隐式间隔复习）：
   当学生独立解出一道高阶综合题时，向其直接前驱（权重 0.5）与二级前驱（权重 0.25）
   自动传递隐式复习信用，自动延长底层旧错题的复习间隔，防止错题本无限堆积造成焦虑。
"""
from __future__ import annotations

import datetime as dt
import json
import sqlite3
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class KnowledgeNode:
    id: str
    name: str
    grade: str          # 初一 | 初二 | 初三
    category: str       # 代数 | 几何 | 函数 | 圆 | 三角统计 | 力学 | 电学 | 化学 | 实验
    prereqs: tuple[str, ...]
    keywords: tuple[str, ...]
    remediation_tip: str
    micro_choices: tuple[str, str]
    subject: str = "数学"


ZHONGKAO_MATH_NODES: tuple[KnowledgeNode, ...] = (
    # ---------------- 代数与方程（初一 → 初三）----------------
    KnowledgeNode(
        id="alg_sign_brackets",
        name="整式去括号与符号变形",
        grade="初一",
        category="代数",
        prereqs=(),
        keywords=("去括号", "移项", "负号", "合并同类项", "整式", "代数变形", "符号"),
        remediation_tip="先圈出负号前的括号与分母，逐项核对变号再合并。",
        micro_choices=("先检查去括号与移项符号", "先统一通分再化简"),
    ),
    KnowledgeNode(
        id="alg_linear_eq",
        name="一元一次方程与不等式",
        grade="初一",
        category="代数",
        prereqs=("alg_sign_brackets",),
        keywords=("一元一次", "不等式", "解集", "取值范围", "不等式组"),
        remediation_tip="两边同乘或同除负数时，不等号方向必须翻转并画数轴。",
        micro_choices=("先画数轴标出边界端点", "先检验系数正负与变号"),
    ),
    KnowledgeNode(
        id="alg_factoring",
        name="因式分解与乘法公式",
        grade="初二",
        category="代数",
        prereqs=("alg_sign_brackets",),
        keywords=("因式分解", "完全平方", "平方差", "十字相乘", "提公因式"),
        remediation_tip="先看有无公因式，再对照平方差、完全平方或十字相乘结构。",
        micro_choices=("先提取公因式再分解", "配成平方差或完全平方"),
    ),
    KnowledgeNode(
        id="alg_fraction_eq",
        name="分式化简与分式方程增根",
        grade="初二",
        category="代数",
        prereqs=("alg_factoring", "alg_linear_eq"),
        keywords=("分式", "增根", "最简公分母", "分母不为零", "分式方程"),
        remediation_tip="去分母后必须写验根步骤，先标出使分母为零的禁区值。",
        micro_choices=("先标出分母不为零的限制", "先因式分解找最简公分母"),
    ),
    KnowledgeNode(
        id="alg_radical",
        name="二次根式与非负性",
        grade="初二",
        category="代数",
        prereqs=("alg_sign_brackets",),
        keywords=("二次根式", "根号", "非负性", "算术平方根", "最简二次根式"),
        remediation_tip="看到根号先写被开方数 ≥ 0，注意 √(a²)=|a| 别漏绝对值。",
        micro_choices=("先写被开方数的非负条件", "注意开方后保留绝对值讨论"),
    ),
    KnowledgeNode(
        id="alg_quadratic_solve",
        name="一元二次方程配方与求根",
        grade="初三",
        category="代数",
        prereqs=("alg_factoring", "alg_radical"),
        keywords=("一元二次方程", "配方", "求根公式", "降次"),
        remediation_tip="配方前先把二次项系数化为 1，常数项配一次项系数一半的平方。",
        micro_choices=("先把二次项系数化为1再配方", "尝试十字相乘或直接套求根公式"),
    ),
    KnowledgeNode(
        id="alg_discriminant_vieta",
        name="判别式 Δ 与韦达定理",
        grade="初三",
        category="代数",
        prereqs=("alg_quadratic_solve", "alg_linear_eq"),
        keywords=("判别式", "韦达定理", "根与系数", "两实根", "实数根", "Δ"),
        remediation_tip="用韦达定理前先检查二次项系数 ≠ 0 且 Δ ≥ 0。",
        micro_choices=("先补全 a≠0 与 Δ≥0 条件", "把目标式改写成 x₁+x₂ 与 x₁x₂"),
    ),
    KnowledgeNode(
        id="alg_param_cases",
        name="含参方程与分类讨论",
        grade="初三",
        category="代数",
        prereqs=("alg_discriminant_vieta", "alg_linear_eq"),
        keywords=("含参", "分类讨论", "参数", "动点讨论", "漏解", "分情况"),
        remediation_tip="列出所有临界点（系数为0、Δ=0、边界重合），逐段验证是否舍根。",
        micro_choices=("先列出所有临界点分情况", "检验每段解是否满足原题范围"),
    ),

    # ---------------- 几何与三角形（初一 → 初三）----------------
    KnowledgeNode(
        id="geo_parallel_angle",
        name="平行线与三角形内外角",
        grade="初一",
        category="几何",
        prereqs=(),
        keywords=("平行线", "内错角", "同位角", "外角", "角平分线", "互余", "互补"),
        remediation_tip="把已知等角用同色符号标在图上，利用外角等于不相邻两内角和导角。",
        micro_choices=("用外角或平行线把角集中到同一三角形", "设未知角 α 列出角关系"),
    ),
    KnowledgeNode(
        id="geo_congruence",
        name="全等三角形判定与性质",
        grade="初二",
        category="几何",
        prereqs=("geo_parallel_angle",),
        keywords=("全等", "SAS", "ASA", "AAS", "SSS", "HL", "对应边"),
        remediation_tip="先圈出公共边、公共角或对顶角，数清已具备的边角条件缺哪一个。",
        micro_choices=("先找公共边/对顶角凑全等", "用等角转化找出缺失的对应角"),
    ),
    KnowledgeNode(
        id="geo_isosceles_bisector",
        name="等腰三角形与中垂线/角平分线",
        grade="初二",
        category="几何",
        prereqs=("geo_congruence",),
        keywords=("等腰", "等边", "三线合一", "中垂线", "垂直平分线", "角平分线性质"),
        remediation_tip="见到等腰想“三线合一”，见到中垂线/角平分线先想等距转化。",
        micro_choices=("利用等腰“三线合一”找垂线或中点", "用中垂线/角平分线做等线段转化"),
    ),
    KnowledgeNode(
        id="geo_pythagoras",
        name="勾股定理与直角三角形",
        grade="初二",
        category="几何",
        prereqs=("geo_parallel_angle", "alg_radical"),
        keywords=("勾股", "直角三角形", "斜边中线", "30度", "弦图"),
        remediation_tip="直角三角形斜边中线等于斜边一半；列方程常设关键线段为 x 写勾股。",
        micro_choices=("设未知边为 x 用勾股列方程", "看直角斜边中点或特殊角边比"),
    ),
    KnowledgeNode(
        id="geo_midline",
        name="三角形中位线与中点构造",
        grade="初二",
        category="几何",
        prereqs=("geo_parallel_angle", "geo_congruence"),
        keywords=("中位线", "中点", "倍长中线", "重心"),
        remediation_tip="见单中点想倍长中线或斜边中线，见双中点直奔中位线平行且一半。",
        micro_choices=("有两个中点先想中位线", "只有一个中点试试倍长中线或斜边中线"),
    ),
    KnowledgeNode(
        id="geo_quadrilateral",
        name="平行四边形与特殊四边形",
        grade="初二",
        category="几何",
        prereqs=("geo_congruence", "geo_pythagoras", "geo_midline"),
        keywords=("平行四边形", "矩形", "菱形", "正方形", "对角线", "梯形"),
        remediation_tip="紧盯对角线性质（互相平分/垂直/相等），把边角集中到对角线构成的三角形。",
        micro_choices=("从对角线的垂直/相等/平分切入", "利用平行对边构造全等或相似"),
    ),
    KnowledgeNode(
        id="geo_similarity_basic",
        name="相似三角形（A字型 / 8字型）",
        grade="初三",
        category="几何",
        prereqs=("geo_parallel_angle", "geo_quadrilateral"),
        keywords=("相似", "A字型", "8字型", "比例线段", "对应边成比例"),
        remediation_tip="先找平行线带来的 A/8 字型，写比例式前先把对应顶点按顺序对齐。",
        micro_choices=("先找平行线里的 A字型/8字型", "找两组等角确定对应顶点顺序"),
    ),
    KnowledgeNode(
        id="geo_similarity_sub",
        name="子母型 / 一线三等角相似",
        grade="初三",
        category="几何",
        prereqs=("geo_similarity_basic", "geo_pythagoras"),
        keywords=("子母型", "一线三等角", "K字型", "射影定理", "母子相似"),
        remediation_tip="共边共角优先查子母相似；一条直线上出现三个等角直奔一线三等角。",
        micro_choices=("检查是否有公共角构成子母相似", "沿直线找三个等角凑一线三等角"),
    ),
    KnowledgeNode(
        id="geo_rotate_hand",
        name="旋转与手拉手模型",
        grade="初三",
        category="几何",
        prereqs=("geo_congruence", "geo_isosceles_bisector", "geo_similarity_basic"),
        keywords=("旋转", "手拉手", "半角模型", "共顶点", "绕点"),
        remediation_tip="找共顶点的两组等腰/相似三角形，盯住旋转角是否相等来配对。",
        micro_choices=("锁定旋转中心找共顶点等边/相似", "看两个旋转角叠加能否得相等夹角"),
    ),
    KnowledgeNode(
        id="geo_cut_extend",
        name="截长补短与辅助线综合",
        grade="初三",
        category="几何",
        prereqs=("geo_congruence", "geo_isosceles_bisector", "geo_midline"),
        keywords=("截长补短", "辅助线", "线段和差", "最值", "将军饮马", "胡不归", "阿氏圆"),
        remediation_tip="证 a+b=c 优先想截长补短；求两线段之和最值先想轴对称折返化直。",
        micro_choices=("把分散线段搬到同一直线比较", "用对称或旋转转化目标线段"),
    ),

    # ---------------- 圆（初三）----------------
    KnowledgeNode(
        id="circle_chord_angle",
        name="垂径定理与圆周角定理",
        grade="初三",
        category="圆",
        prereqs=("geo_pythagoras", "geo_isosceles_bisector"),
        keywords=("垂径定理", "圆周角", "圆心角", "直径所对", "同弧", "等弧", "弦心距"),
        remediation_tip="见直径想 90° 圆周角，见弦与半径先看垂径定理构造的直角三角形。",
        micro_choices=("找同弧所对的圆周角/圆心角转化", "利用直径直角或半径相等找等腰"),
    ),
    KnowledgeNode(
        id="circle_tangent",
        name="圆的切线判定与切线长",
        grade="初三",
        category="圆",
        prereqs=("circle_chord_angle", "geo_parallel_angle"),
        keywords=("切线", "切点", "切线长", "相切", "内切圆"),
        remediation_tip="知切点证垂直（连半径），未知切点作垂直证等于半径；切线长相等常导等腰。",
        micro_choices=("先判断题目是否已知切点", "把切线直角和圆心半径结合导角"),
    ),
    KnowledgeNode(
        id="circle_similarity",
        name="圆与相似综合证明",
        grade="初三",
        category="圆",
        prereqs=("circle_tangent", "geo_similarity_basic", "geo_similarity_sub"),
        keywords=("圆综合", "圆与相似", "相交弦", "切割线", "圆幂", "切线与相似"),
        remediation_tip="把乘积等式改写成比例式，再用同弧圆周角或弦切角锁定一对相似三角形。",
        micro_choices=("把目标乘积改写成比例式找对应三角形", "用圆周角/切线直角配出两组等角"),
    ),
    KnowledgeNode(
        id="circle_hidden",
        name="隐圆与四点共圆",
        grade="初三",
        category="圆",
        prereqs=("circle_chord_angle", "geo_quadrilateral"),
        keywords=("隐圆", "四点共圆", "定弦定角", "对角互补", "动点轨迹"),
        remediation_tip="定点定长、共斜边双直角、对角互补或定弦定角，都是隐藏圆的信号。",
        micro_choices=("检查是否有共斜边双直角或对角互补", "检查动点到某定点距离是否恒定"),
    ),

    # ---------------- 函数综合（初二 → 初三）----------------
    KnowledgeNode(
        id="func_coord_basic",
        name="坐标系距离与中点公式",
        grade="初二",
        category="函数",
        prereqs=("geo_pythagoras",),
        keywords=("坐标系", "坐标", "中点坐标", "两点距离", "象限", "对称点"),
        remediation_tip="坐标求线段长：水平/竖直直接相减加绝对值，斜线段用坐标差套勾股。",
        micro_choices=("先用横纵坐标差表示关键线段", "检查点在象限中的正负号"),
    ),
    KnowledgeNode(
        id="func_linear",
        name="一次函数解析式与交点",
        grade="初二",
        category="函数",
        prereqs=("func_coord_basic", "alg_linear_eq"),
        keywords=("一次函数", "斜率", "截距", "直线", "交点", "待定系数"),
        remediation_tip="两点定直线；两条直线交点就是联立解析式方程组的解。",
        micro_choices=("先设解析式用已知点求系数", "联立两函数方程求交点坐标"),
    ),
    KnowledgeNode(
        id="func_inverse",
        name="反比例函数与 k 的几何意义",
        grade="初三",
        category="函数",
        prereqs=("func_linear", "geo_similarity_basic"),
        keywords=("反比例", "双曲线", "k的几何意义", "xy=k"),
        remediation_tip="点在双曲线上优先设 (m, k/m)，面积题第一时间联想 |k|/2 矩形/三角形。",
        micro_choices=("把面积转化为 |k| 或 |k|/2", "设点坐标 (m, k/m) 表达边长关系"),
    ),
    KnowledgeNode(
        id="func_quad_form",
        name="二次函数解析式、对称轴与平移",
        grade="初三",
        category="函数",
        prereqs=("alg_quadratic_solve", "func_coord_basic"),
        keywords=("二次函数", "抛物线", "顶点", "对称轴", "平移", "开口", "交点式"),
        remediation_tip="已知顶点用顶点式，已知 x 轴两交点用交点式；对称轴 x=-b/(2a) 是核心。",
        micro_choices=("先挑最省算的解析式形态（顶点/交点/一般）", "先标出对称轴与开口方向"),
    ),
    KnowledgeNode(
        id="func_quad_extrema",
        name="二次函数区间最值与含参讨论",
        grade="初三",
        category="函数",
        prereqs=("func_quad_form", "alg_param_cases"),
        keywords=("二次函数最值", "区间最值", "定轴动区间", "动轴定区间", "增减性"),
        remediation_tip="画简图比较对称轴与区间左、中、右三者的位置，切忌直接代顶点不看定义域。",
        micro_choices=("先看对称轴是否落在给定自变量区间内", "比较区间两端点离对称轴的远近"),
    ),
    KnowledgeNode(
        id="func_quad_area",
        name="二次函数面积（铅垂高法）",
        grade="初三",
        category="函数",
        prereqs=("func_quad_form", "func_linear", "func_quad_extrema"),
        keywords=("铅垂高", "水平宽", "抛物线面积", "三角形面积最大", "面积最值"),
        remediation_tip="斜三角形面积优先用 1/2 × 水平宽 × 铅垂高，设动点横坐标 m 写成关于 m 的二次函数。",
        micro_choices=("用铅垂高×水平宽表达动三角形面积", "先求对边直线解析式再算纵坐标差"),
    ),
    KnowledgeNode(
        id="func_quad_exist",
        name="二次函数存在性综合（动点压轴）",
        grade="初三",
        category="函数",
        prereqs=("func_quad_area", "geo_quadrilateral", "geo_similarity_basic", "alg_param_cases"),
        keywords=("存在性", "动点", "等腰存在", "直角存在", "平行四边形存在", "相似存在", "压轴"),
        remediation_tip="存在性先分类再列式：等腰按三边分、直角按三顶点分、平行四边形按对角线中点相等分。",
        micro_choices=("先按分类标准列出全部可能情况", "把几何条件翻译成坐标方程（中点/勾股/比例）"),
    ),

    # ---------------- 三角函数与统计概率 ----------------
    KnowledgeNode(
        id="trig_ratio",
        name="锐角三角函数与特殊角",
        grade="初三",
        category="三角统计",
        prereqs=("geo_pythagoras", "geo_similarity_basic"),
        keywords=("三角函数", "sin", "cos", "tan", "正弦", "余弦", "正切", "特殊角"),
        remediation_tip="三角函数必须在直角三角形里用，不在直角里先考虑转化等角或构造直角。",
        micro_choices=("检查目标角是否已在直角三角形中", "用等角转移到已知边长的直角三角形"),
    ),
    KnowledgeNode(
        id="trig_apply",
        name="解直角三角形实际应用",
        grade="初三",
        category="三角统计",
        prereqs=("trig_ratio", "alg_linear_eq"),
        keywords=("仰角", "俯角", "坡度", "方位角", "测高", "解直角三角形"),
        remediation_tip="找两个共享公共高或公共底边的直角三角形，设公共边为 x 联立列式。",
        micro_choices=("先锁定两个直角三角形的公共边", "把仰角/方位角先标清在直角图上"),
    ),
    KnowledgeNode(
        id="stat_prob",
        name="统计图表与概率树状图",
        grade="初三",
        category="三角统计",
        prereqs=("alg_linear_eq",),
        keywords=("概率", "树状图", "列表法", "方差", "中位数", "众数", "频数", "扇形图"),
        remediation_tip="概率先判“放回还是不放回”，两步列表、三步画树状图防漏算。",
        micro_choices=("先确认事件是有放回还是无放回", "核对样本总数与有利结果是否等可能"),
    ),
)

# 浙江中考科学（150 分核心：物理力学/浮力压强/功和能/电学 + 化学酸碱盐/金属/守恒计算，20 节点 DAG）
ZHONGKAO_SCIENCE_NODES: tuple[KnowledgeNode, ...] = (
    # ---------------- 物理力学与浮力压强 ----------------
    KnowledgeNode(
        id="sci_unit_density",
        name="物理单位换算与密度公式",
        grade="初一",
        category="力学",
        prereqs=(),
        keywords=("密度", "质量", "体积", "单位换算", "cm³", "kg/m³", "g/cm³", "ρ=m/V"),
        remediation_tip="代公式前先把 cm³↔m³、g↔kg、km/h↔m/s 全部统一到国际单位制。",
        micro_choices=("先统一把物理量换算成国际单位", "先核对题目求的是总体积还是实心体积"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_force_balance",
        name="受力分析与二力平衡/摩擦力",
        grade="初一",
        category="力学",
        prereqs=("sci_unit_density",),
        keywords=("受力分析", "二力平衡", "摩擦力", "静摩擦", "滑动摩擦", "匀速直线", "合力", "牛顿第一"),
        remediation_tip="先选研究对象，按“重、弹、摩”顺次画箭头；静止或匀速必找平衡力。",
        micro_choices=("按重、弹、摩顺序画完整受力图", "先判断物体处于静止/匀速还是变速"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_pressure_solid_liquid",
        name="固体压强与液体压强",
        grade="初二",
        category="力学",
        prereqs=("sci_force_balance",),
        keywords=("压强", "液体压强", "大气压", "p=F/S", "p=ρgh", "帕斯卡", "连通器", "深度h"),
        remediation_tip="液体压强先算 p=ρgh 再算 F=pS；柱形容器压强变化可直接比 ΔG/S。",
        micro_choices=("先判固体用 p=F/S 还是液体用 p=ρgh", "核对受力面积 S 或液面竖直深度 h"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_buoyancy",
        name="浮力计算与沉浮条件综合",
        grade="初二",
        category="力学",
        prereqs=("sci_pressure_solid_liquid", "sci_force_balance"),
        keywords=("浮力", "阿基米德", "漂浮", "悬浮", "下沉", "V排", "密度计", "浮沉"),
        remediation_tip="漂浮/悬浮优先用 F浮=G物，已知排开体积用 F浮=ρ液gV排，先判沉浮态再列式。",
        micro_choices=("先判断物体漂浮、悬浮还是沉底", "对比 F浮=G物 与阿基米德公式找等量"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_lever_pulley",
        name="杠杆平衡与滑轮组机械效率",
        grade="初三",
        category="力学",
        prereqs=("sci_force_balance",),
        keywords=("杠杆", "力臂", "最小力", "滑轮组", "动滑轮", "机械效率", "有用功", "总功"),
        remediation_tip="画力臂必从支点向力的作用线作垂线；求最小力先找支点到作用点的最长连线。",
        micro_choices=("从支点向力的作用线作垂线找力臂", "先数清承担动滑轮的绳子段数 n"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_work_energy",
        name="功、功率与机械能转化",
        grade="初三",
        category="力学",
        prereqs=("sci_lever_pulley", "sci_buoyancy"),
        keywords=("功", "功率", "动能", "重力势能", "机械能", "W=Fs", "P=Fv", "能量守恒"),
        remediation_tip="匀速直线运动优先试 P=Fv；判断机械能是否守恒必查有无摩擦力做功生热。",
        micro_choices=("看物体是否匀速尝试 P=Fv", "排查过程有无克服摩擦/阻力做功"),
        subject="科学",
    ),

    # ---------------- 物理电学与电磁 ----------------
    KnowledgeNode(
        id="sci_circuit_basic",
        name="串并联电路识别与电表测量对象",
        grade="初二",
        category="电学",
        prereqs=(),
        keywords=("串联", "并联", "电流表", "电压表", "短路", "断路", "电路故障", "等效电路"),
        remediation_tip="化简电路口诀：电流表看作导线、电压表看作断路，先画等效图再看表测谁。",
        micro_choices=("先把电压表去表化简看串并联", "用导线/断路法确认电压表抱住哪个用电器"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_ohms_law",
        name="欧姆定律与动态电路分析",
        grade="初二",
        category="电学",
        prereqs=("sci_circuit_basic",),
        keywords=("欧姆定律", "滑动变阻器", "动态电路", "U=IR", "定值电阻", "比值变化", "极值范围"),
        remediation_tip="串联动态电路盯住电源电压不变，定值电阻满足 ΔU/ΔI = R定。",
        micro_choices=("先看滑片移动后总电阻和总电流变化", "检查定值电阻的 ΔU/ΔI 是否等于自身阻值"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_electric_power",
        name="电功、电功率与多档位加热器",
        grade="初三",
        category="电学",
        prereqs=("sci_ohms_law", "sci_unit_density"),
        keywords=("电功率", "焦耳定律", "加热档", "保温档", "额定功率", "kW·h", "电能表", "P=U²/R"),
        remediation_tip="家庭电压 220V 恒定，判断高低温档直接用 P=U²/R总：总电阻越小功率越大。",
        micro_choices=("按 P=U²/R总 比较不同开关状态的总电阻", "核对铭牌额定值与实际电压是否一致"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_electromagnetism",
        name="电磁铁、安培定则与电磁感应",
        grade="初二",
        category="电学",
        prereqs=("sci_circuit_basic",),
        keywords=("电磁铁", "安培定则", "右手螺旋", "电磁感应", "电动机", "发电机", "磁场", "电磁继电器"),
        remediation_tip="区分电生磁（有电源、电动机）与磁生电（无电源、切割磁感线、发电机）。",
        micro_choices=("先看电路中有无外部电源区分电/发", "用右手螺旋定则先标出线圈电流方向"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_optics_heat",
        name="凸透镜成像与比热容热平衡",
        grade="初二",
        category="力学",
        prereqs=("sci_unit_density",),
        keywords=("凸透镜", "焦距", "实像", "虚像", "比热容", "热值", "Q=cmΔt", "热效率", "物态变化"),
        remediation_tip="凸透镜口诀“物近像远像变大”；热平衡计算 Q吸=Q放 别漏审“升高到”与“升高了”。",
        micro_choices=("比较物距 u 与一倍/两倍焦距 f 的区间", "核对题目给的是温度变化量 Δt 还是末温"),
        subject="科学",
    ),

    # ---------------- 化学核心（初三科学重头戏）----------------
    KnowledgeNode(
        id="sci_chem_formula",
        name="化学式、化合价与方程式配平",
        grade="初二",
        category="化学",
        prereqs=(),
        keywords=("化学式", "化合价", "化学方程式", "配平", "原子守恒", "相对分子质量", "质量比"),
        remediation_tip="写方程式先核对化学式脚标，再配平原子个数，最后补齐条件与 ↑/↓ 符号。",
        micro_choices=("先检查化学式与方程式是否配平", "按相对分子质量×系数核对质量比"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_solution_mass",
        name="溶解度曲线与溶质质量分数",
        grade="初二",
        category="化学",
        prereqs=("sci_chem_formula",),
        keywords=("溶解度", "饱和溶液", "溶质质量分数", "结晶", "稀释", "析出晶体"),
        remediation_tip="饱和溶液质量分数 = S/(100+S)；降温结晶先判溶质质量是否减少、溶剂是否不变。",
        micro_choices=("确认该温度下溶液是否达到饱和", "分清溶质、溶剂与溶液总质量的变化"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_mass_conservation",
        name="质量守恒定律与化学方程式计算",
        grade="初三",
        category="化学",
        prereqs=("sci_chem_formula", "sci_solution_mass"),
        keywords=("质量守恒", "差量法", "过量计算", "反应后溶液", "沉淀质量", "气体质量", "图像拐点"),
        remediation_tip="先找图像拐点或质量差算出纯气体/沉淀，再判哪一种反应物完全耗尽（过量分析）。",
        micro_choices=("先用质量差找出生成的气体或沉淀量", "判断题目中哪种反应物过量、哪种完全反应"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_acid_base_salt",
        name="酸碱盐复分解反应与离子共存",
        grade="初三",
        category="化学",
        prereqs=("sci_chem_formula",),
        keywords=("酸碱盐", "复分解", "pH", "中和反应", "离子共存", "碳酸钠", "氢氧化钠", "变质"),
        remediation_tip="复分解发生必须生成沉淀、气体或水；检验 NaOH 变质前先用过量 CaCl₂/BaCl₂ 除尽 CO₃²⁻。",
        micro_choices=("检查两两离子组合能否产生沉淀/气体/水", "考虑是否需要先排除干扰离子再检验"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_metal_activity",
        name="金属活动性顺序与滤液滤渣判断",
        grade="初三",
        category="化学",
        prereqs=("sci_chem_formula", "sci_acid_base_salt"),
        keywords=("金属活动性", "置换反应", "滤液", "滤渣", "银铜铁锌", "优先反应"),
        remediation_tip="遵循“远距离优先置换”原则，按反应先后分段列清滤渣与滤液成分。",
        micro_choices=("按活动性差距排定优先置换顺序", "按加入量分临界点讨论滤渣与滤液成分"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_gas_prep",
        name="气体制取、除杂检验与实验探究",
        grade="初三",
        category="实验",
        prereqs=("sci_acid_base_salt",),
        keywords=("气体制取", "除杂", "干燥", "检验", "控制变量", "实验探究", "装置气密性", "CO2", "O2", "H2"),
        remediation_tip="除杂原则“不增不减易分离”，先除杂后干燥、先检验水蒸气再检验其他气体。",
        micro_choices=("核对除杂试剂是否会引入新杂质或消耗原气体", "检查实验是否严格控制单一变量"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_bio_metabolism",
        name="光合呼吸作用与人体新陈代谢",
        grade="初三",
        category="实验",
        prereqs=(),
        keywords=("光合作用", "呼吸作用", "蒸腾作用", "血液循环", "尿液形成", "酶", "对照实验", "生态"),
        remediation_tip="先标清黑暗（仅呼吸）与光照（净光合=总光合-呼吸）阶段，看清纵坐标含义。",
        micro_choices=("区分纵坐标是净吸收量还是总产生量", "找清对照组与实验组的唯一自变量"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_energy_comprehensive",
        name="力电热综合计算（中考科学压轴）",
        grade="初三",
        category="力学",
        prereqs=("sci_work_energy", "sci_electric_power", "sci_optics_heat"),
        keywords=("力电综合", "电热综合", "热机效率", "自动控制电路", "压敏电阻", "热敏电阻", "科学压轴"),
        remediation_tip="先拆成“控制电路（欧姆定律）”和“工作电路/力学子过程”，找到两者的联动临界量。",
        micro_choices=("先分别画出控制电路与工作/受力关系", "锁定热敏/压敏电阻的临界阻值对应状态"),
        subject="科学",
    ),
    KnowledgeNode(
        id="sci_chem_inference",
        name="物质推断、框图转化与实验定量综合",
        grade="初三",
        category="化学",
        prereqs=("sci_mass_conservation", "sci_acid_base_salt", "sci_metal_activity"),
        keywords=("物质推断", "框图", "流程图", "工艺流程", "定量探究", "碱石灰", "黑色固体", "蓝色沉淀"),
        remediation_tip="先抓特征颜色/沉淀/气体突破口（如红褐 Fe(OH)₃、蓝 Cu(OH)₂），再顺藤摸瓜逐框验算。",
        micro_choices=("先锁定特征颜色或独特反应作为突破口", "把推出的物质代回整张框图验证每一步"),
        subject="科学",
    ),
)

ZHONGKAO_ALL_NODES: tuple[KnowledgeNode, ...] = ZHONGKAO_MATH_NODES + ZHONGKAO_SCIENCE_NODES
NODE_BY_ID: dict[str, KnowledgeNode] = {n.id: n for n in ZHONGKAO_ALL_NODES}


def resolve_knowledge_node(
    topic_tag: str = "",
    problem_text: str = "",
    stuck_reason: str = "",
    subject: str = "",
) -> KnowledgeNode:
    """将题目标签/题干映射到最匹配的中考数学/科学图谱节点（0ms 确定性匹配，永不失败）."""
    t_tag = (topic_tag or "").strip()
    p_txt = (problem_text or "").strip()[:400]
    combined_low = f"{t_tag} {p_txt}".lower()
    norm_sub = (subject or "").strip()

    pool: tuple[KnowledgeNode, ...] = ZHONGKAO_ALL_NODES
    if norm_sub == "数学":
        pool = ZHONGKAO_MATH_NODES
    elif norm_sub == "科学":
        pool = ZHONGKAO_SCIENCE_NODES

    best_node: KnowledgeNode | None = None
    best_score = 0
    for node in pool:
        score = 0
        if node.name in t_tag or (t_tag and t_tag in node.name):
            score += 12
        for kw in node.keywords:
            kw_low = kw.lower()
            if kw_low in t_tag.lower():
                score += 6
            elif kw_low in combined_low:
                score += 3
        # 优先匹配信息密度更高（更具体/有前驱）的初三综合节点
        if score > 0:
            score += len(node.prereqs)
        if score > best_score:
            best_score = score
            best_node = node

    if best_node is not None:
        return best_node

    if norm_sub == "科学":
        return NODE_BY_ID["sci_force_balance"]

    # 按卡壳类型兜底到最常见数学节点
    reason_defaults = {
        "algebra_slip": "alg_sign_brackets",
        "case_split": "alg_param_cases",
        "aux_line": "geo_cut_extend",
        "read_miss": "geo_similarity_basic",
        "concept_gap": "func_quad_form",
    }
    return NODE_BY_ID[reason_defaults.get(stuck_reason, "geo_similarity_basic")]


def get_ancestors_with_weight(node_id: str, max_depth: int = 2) -> dict[str, float]:
    """返回指定节点的前驱祖先及其 FIRe 隐式信用权重（深度1=0.5, 深度2=0.25）."""
    node = NODE_BY_ID.get(node_id)
    if not node:
        return {}
    weights: dict[str, float] = {}
    frontier: list[tuple[str, int]] = [(pid, 1) for pid in node.prereqs if pid in NODE_BY_ID]
    while frontier:
        cur_id, depth = frontier.pop(0)
        if depth > max_depth or cur_id == node_id:
            continue
        w = 0.5 if depth == 1 else 0.25
        if cur_id not in weights or w > weights[cur_id]:
            weights[cur_id] = w
        if depth < max_depth:
            cur_node = NODE_BY_ID.get(cur_id)
            if cur_node:
                for p2 in cur_node.prereqs:
                    if p2 in NODE_BY_ID:
                        frontier.append((p2, depth + 1))
    return weights


def get_prereq_summary(node_id: str) -> list[dict[str, str]]:
    """返回某节点的直接前驱信息（用于错因溯源卡片与 UI 展示）."""
    node = NODE_BY_ID.get(node_id)
    if not node:
        return []
    out: list[dict[str, str]] = []
    for pid in node.prereqs:
        pn = NODE_BY_ID.get(pid)
        if pn:
            out.append(
                {
                    "id": pn.id,
                    "name": pn.name,
                    "grade": pn.grade,
                    "category": pn.category,
                    "remediation_tip": pn.remediation_tip,
                }
            )
    return out


def _next_interval_days(strength: float) -> float:
    """FIRe 间隔阶梯：1天 -> 3天 -> 7天 -> 14天 -> 30天."""
    if strength < 1.0:
        return 1.0
    if strength < 2.0:
        return 3.0
    if strength < 3.0:
        return 7.0
    if strength < 4.5:
        return 14.0
    return 30.0


def apply_fire_outcome(
    conn: sqlite3.Connection,
    owner_user_id: int,
    node_id: str,
    independent_pass: bool,
    today: dt.date | None = None,
) -> dict[str, Any]:
    """记录本次做题结果并运行 FIRe 隐式间隔复习传播.

    - independent_pass=True（未止损且 0 提示独立做出）:
      当前节点 +1.0 熟练度，直接前驱 +0.5，二级前驱 +0.25；
      并自动为对应前驱节点下尚未复盘的旧 desk_problem_logs 顺延复盘日（隐式减负）。
    - independent_pass=False（止损或使用了提示）:
      当前节点间隔重置为 1 天，提醒明日优先微复盘；不给前驱加分。
    """
    today_d = today or dt.date.today()
    today_str = today_d.isoformat()
    node = NODE_BY_ID.get(node_id)
    if not node:
        return {
            "node_id": "",
            "node_name": "",
            "credited_prereqs": [],
            "compressed_review_count": 0,
        }

    def _upsert_mastery(nid: str, delta: float, is_implicit: bool, reset_on_fail: bool = False) -> float:
        row = conn.execute(
            """SELECT rep_strength, interval_days, implicit_credits
               FROM desk_fire_mastery
               WHERE owner_user_id = ? AND node_id = ?""",
            (owner_user_id, nid),
        ).fetchone()
        if row:
            cur_s = float(row["rep_strength"] or 0.0)
            cur_imp = int(row["implicit_credits"] or 0)
        else:
            cur_s = 0.0
            cur_imp = 0

        if reset_on_fail:
            new_s = max(0.0, cur_s - 0.5)
            new_iv = 1.0
        else:
            new_s = min(6.0, round(cur_s + delta, 2))
            new_iv = _next_interval_days(new_s)
        next_due = (today_d + dt.timedelta(days=int(round(new_iv)))).isoformat()
        new_imp = cur_imp + (1 if is_implicit else 0)
        conn.execute(
            """INSERT INTO desk_fire_mastery
               (owner_user_id, node_id, rep_strength, interval_days, next_review_date,
                implicit_credits, last_practiced_at)
               VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(owner_user_id, node_id) DO UPDATE SET
                   rep_strength = excluded.rep_strength,
                   interval_days = excluded.interval_days,
                   next_review_date = excluded.next_review_date,
                   implicit_credits = excluded.implicit_credits,
                   last_practiced_at = CURRENT_TIMESTAMP""",
            (owner_user_id, nid, new_s, new_iv, next_due, new_imp),
        )
        return new_iv

    credited_prereqs: list[dict[str, Any]] = []
    compressed_review_count = 0

    if independent_pass:
        _upsert_mastery(node.id, delta=1.0, is_implicit=False)
        ancestors = get_ancestors_with_weight(node.id, max_depth=2)
        for anc_id, weight in ancestors.items():
            iv = _upsert_mastery(anc_id, delta=weight, is_implicit=True)
            anc_node = NODE_BY_ID[anc_id]
            credited_prereqs.append(
                {
                    "id": anc_node.id,
                    "name": anc_node.name,
                    "grade": anc_node.grade,
                    "credit": weight,
                    "interval_days": int(round(iv)),
                }
            )
            # 顺延该前驱节点下待复盘的旧日志（仅当权重 >= 0.5 或新间隔 >= 3 天时执行隐式减负）
            if iv >= 3.0:
                snooze_until = (today_d + dt.timedelta(days=int(round(iv)))).isoformat()
                cur_u = conn.execute(
                    """UPDATE desk_problem_logs
                       SET fire_snoozed_until = ?,
                           fire_implicit_count = COALESCE(fire_implicit_count, 0) + 1
                       WHERE owner_user_id = ?
                         AND knowledge_node_id = ?
                         AND study_date < ?
                         AND transfer_status = 'pending'
                         AND (fire_snoozed_until IS NULL OR fire_snoozed_until < ?)""",
                    (snooze_until, owner_user_id, anc_id, today_str, snooze_until),
                )
                compressed_review_count += max(0, int(cur_u.rowcount or 0))
    else:
        _upsert_mastery(node.id, delta=0.0, is_implicit=False, reset_on_fail=True)

    return {
        "node_id": node.id,
        "node_name": node.name,
        "grade": node.grade,
        "prereqs": get_prereq_summary(node.id),
        "credited_prereqs": credited_prereqs,
        "compressed_review_count": compressed_review_count,
    }


def trace_prerequisite_gaps(
    logs: list[dict[str, Any]],
    limit: int = 3,
) -> list[dict[str, Any]]:
    """根据近期卡壳/求助日志，向上溯源最高频的初一/初二/前驱薄弱知识链."""
    scores: dict[str, float] = {}
    affected: dict[str, set[str]] = {}

    for row in logs:
        parked = int(row.get("parked") or 0) == 1
        hints = int(row.get("hints_count") or 0)
        if not parked and hints <= 0:
            continue
        severity = 2.0 if parked else 1.0
        nid = str(row.get("knowledge_node_id") or "").strip()
        node = NODE_BY_ID.get(nid) if nid else None
        if node is None:
            node = resolve_knowledge_node(
                topic_tag=str(row.get("topic_tag") or ""),
                problem_text=str(row.get("problem_label") or ""),
                stuck_reason=str(row.get("stuck_reason") or ""),
            )
        src_label = str(row.get("topic_tag") or node.name).strip()[:20]

        # 直接前驱优先归因（跨年级溯源权重加成，优先暴露初一/初二根因漏洞）
        if node.prereqs:
            for pid in node.prereqs:
                pn = NODE_BY_ID.get(pid)
                if not pn:
                    continue
                grade_boost = 1.25 if pn.grade in ("初一", "初二") else 1.0
                scores[pid] = scores.get(pid, 0.0) + severity * grade_boost
                affected.setdefault(pid, set()).add(src_label)
        else:
            scores[node.id] = scores.get(node.id, 0.0) + severity
            affected.setdefault(node.id, set()).add(src_label)

    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    out: list[dict[str, Any]] = []
    for pid, sc in ranked[:limit]:
        pn = NODE_BY_ID[pid]
        out.append(
            {
                "node_id": pn.id,
                "name": pn.name,
                "grade": pn.grade,
                "category": pn.category,
                "impact_score": round(sc, 1),
                "affected_topics": sorted(affected.get(pid, set()))[:3],
                "remediation_tip": pn.remediation_tip,
            }
        )
    return out


def serialize_prereq_ids(node: KnowledgeNode) -> str:
    return json.dumps(list(node.prereqs), ensure_ascii=False)
