/**
 * 更新日志 + 新功能提醒
 *
 * 数据维护在 RELEASES，最新版本放最前面。
 * 每次发版：
 *   1. 在 RELEASES 顶部追加一条，version 与 utils/version.js 的 VERSION 一致
 *   2. items 里用 tag 标出类型：new（新功能）/ improve（改进）/ fix（修复）
 *      —— 只有 tag: 'new' 会被抽出来做「新功能提醒」
 *
 * 提醒机制：把用户「已读版本」存在 storage。当前版本比已读版本新，
 * 且新版本里有 new 项，就在首页顶部展示一条可关闭的提醒条。
 * 首次安装（没有已读记录）静默记为当前版本，不打扰。
 */

const SEEN_KEY = 'gds_seen_version';

const RELEASES = [
  {
    version: '1.13.0',
    date: '2026-12-06',
    items: [
      { tag: 'new', text: '新增独立入口「3D 立体示意图」：支持将中小型器件或子单元 GDS 转成可旋转、缩放、平移的 3D 立体结构，方便工程展示、工艺讨论和科研配图' },
      { tag: 'new', text: '3D 视图内置 7 层硅光微环调制器示例，支持自动阶梯 / 硅光 SOI / 薄膜铌酸锂 / CMOS 四套参考模板，以及逐层调 Z₀、厚度、透明度和显隐（按文件自动记住）' },
      { tag: 'new', text: '3D 视图支持从微信聊天导入 JSON / CSV 工艺厚度规则，自动按层号精准匹配高度与厚度并可存为「我的规则」模板跨版图复用，还能一键复制规则 JSON 共享' },
      { tag: 'new', text: '3D 视图支持 Z 轴高度倍率、层间爆炸展开、X/Y 实时截面剖切、深底/白底切换、纯图模式和一键存图到相册' },
      { tag: 'improve', text: '大版图导入 3D 时会给出体量建议并支持随时切换单个 Cell；源版图缺失引用或触发面数上限时会明确提示并在存图前二次确认' },
    ],
  },
  {
    version: '1.12.6',
    date: '2026-12-05',
    items: [
      { tag: 'fix', text: '版本对比：换掉 A 或 B 的文件之后，会重新确认要比哪个单元，不再沿用上一份文件的单元（之前可能拿两个不相干的单元在比，还说「没有差异」）' },
      { tag: 'fix', text: '手动选的单元和自动匹配的单元分开了：换版后自动匹配会重新算一次，你手动指定的那个保持不变' },
      { tag: 'fix', text: '自动匹配不到同名单元、只能改用默认单元时，结果会明确标出「不是你要的那个单元」，不再当成完整核对报告「没有差异」' },
    ],
  },
  {
    version: '1.12.5',
    date: '2026-12-05',
    items: [
      { tag: 'fix', text: '版本对比：缺口是用好几块图形拼出来的时候，之前会漏报「没有差异」，现在能正常标出来' },
      { tag: 'fix', text: '版本对比：互相重叠的图元特别多时会漏查一块，之前却报「完全一致」，现在会明确提示「有部分区域没核对完」' },
      { tag: 'fix', text: '子单元在文件里写的是「绝对尺寸」时，不再被父单元的放大倍数二次放大' },
      { tag: 'improve', text: '对比页把「容差 1 nm」改成「边界容差」，并说明它不等于能查出的最小缝宽或孔径' },
      { tag: 'improve', text: '文件里引用了不存在的单元、或单元互相引用成环时，会提示结果不完整，不再静默跳过' },
    ],
  },
  {
    version: '1.12.4',
    date: '2026-12-04',
    items: [
      { tag: 'fix', text: '特别大的版图自动简化时，长蛇形波导不再出现横穿弯道的斜线，U 型弯也不会被填成一块三角形' },
      { tag: 'improve', text: '简化时按图形复杂程度分配：复杂波导优先保住轮廓，大量小方块不再挤占它们的份额' },
    ],
  },
  {
    version: '1.12.3',
    date: '2026-12-04',
    items: [
      { tag: 'improve', text: '层颜色在浅色和深色画布上都更清楚了：之前有几个偏亮的层在白底上发淡，现在全部加深到看得清（各层颜色会整体变深一些）' },
      { tag: 'fix', text: '横屏下选「当前视野」做检查时，检查范围与屏幕上真正看得见的区域对齐，不再把底部图层条遮住的那一条算进去' },
      { tag: 'improve', text: '波导断点检查提速：39.5MB 的大版图从约 19 秒降到约 15 秒' },
    ],
  },
  {
    version: '1.12.2',
    date: '2026-12-04',
    items: [
      { tag: 'fix', text: '横屏下标注栏的撤销、清空、转发按钮和色块不再被放大，也不会再挡住右上角的缩略导航图' },
      { tag: 'fix', text: '横屏下底部图层快捷条不再被拉高撑大，也不会贴着手机底部横条被裁掉一半' },
      { tag: 'fix', text: '横屏下缩略图角标、工具栏小圆点、左下比例尺、各种弹窗里的字号和间距统一缩回正常尺寸' },
      { tag: 'improve', text: '横屏时底部这一排控件会自动给 iPhone 的底部横条让出位置' },
    ],
  },
  {
    version: '1.12.1',
    date: '2026-12-04',
    items: [
      { tag: 'fix', text: '两个不同层号撞成同一个颜色的问题修好了（之前层号相差 31 的倍数就会同色，比如 20/0 和 113/0）' },
      { tag: 'improve', text: '层颜色改为按层号连续算出来，同一层号在任何版图、任何版本里颜色都不变，不会这次是这个色、下次换一个' },
      { tag: 'improve', text: '层数很多的版图也能保证每层一个独立颜色，不再靠固定的几十种颜色循环取用' },
    ],
  },
  {
    version: '1.12.0',
    date: '2026-12-04',
    items: [
      { tag: 'new', text: '横握手机自动横屏：版图和所有按钮一起转过来，宽版图一屏能看全，不用来回拖' },
      { tag: 'new', text: '手机锁了竖屏也能横着看：点右下角「⟳ 横屏」，整个界面转 90°，不用去改系统设置' },
      { tag: 'improve', text: '横屏时操作栏挪到右边一竖条，图层、单元、区域和 DRC 面板改成右侧贴边抽屉，画面留得更宽' },
      { tag: 'improve', text: '横竖屏切换后不会跳回全览：放大看的那个位置和比例保留着，版本对比的差异清单也不会丢' },
      { tag: 'improve', text: '横屏下截图导出的仍是正向宽屏图，转发出去不用歪着头看' },
    ],
  },
  {
    version: '1.11.1',
    date: '2026-12-03',
    items: [
      { tag: 'fix', text: '版本对比：带很多方孔的版图上，个别孔被改掉却报「无差异」，现已能逐个找出来，每处差异定位到对应孔里' },
      { tag: 'fix', text: '版本对比：同一次改动里相距很远的几处差异，不再被合并成一个大框、中心落在没改动的空地上' },
      { tag: 'fix', text: '版本对比：扫描过程中切换图层显隐，结束后会提示「范围已变，点此重新核对」，不会拿旧结果当最新' },
      { tag: 'fix', text: '波导断点：波导被纵向切成多条窄条时（如四等分），之前识别不到端面会漏报，现在能正常检出断口' },
      { tag: 'improve', text: '波导断点：当图上没有可检查的波导端面时，结果会说清「未识别到可检查波导端面」，不再显示「完整检查完成」' },
      { tag: 'fix', text: '删除文件后若残留的标注/书签没清干净，首页会提示并可一键重试清理' },
    ],
  },
  {
    version: '1.11.0',
    date: '2026-12-03',
    items: [
      { tag: 'new', text: '新增「版本差异对比」：选旧版和新版，删掉的标红、新增的标绿，能逐处跳过去看' },
      { tag: 'new', text: '对比页两版同步缩放平移，可 A/B 闪视切换，还能只看差异或单看某一层' },
      { tag: 'new', text: '单元选择改成层级树，任何子单元都能点进去单独看，不用再靠顶层拆分' },
      { tag: 'new', text: '标注新增圈选、框选、箭头；截图能带比例尺和中心坐标水印，一键发微信或存相册' },
      { tag: 'improve', text: '同一层号在不同版图里颜色固定，跨版本对比时不会看错层' },
    ],
  },
  {
    version: '1.10.3',
    date: '2026-12-03',
    items: [
      { tag: 'improve', text: '检查进行中的提示改成说人话：可以切到后台继续看版图，不用干等' },
      { tag: 'improve', text: '大版图的提示改成建议先查当前视野，并说明可以后台等待' },
      { tag: 'improve', text: '加载大版图时的提示改成「正在加载版图细节」' },
    ],
  },
  {
    version: '1.10.2',
    date: '2026-12-03',
    items: [
      { tag: 'fix', text: '多孔平板、SWG 光栅、大电极台阶、方形通孔、100nm 细笔画不再被当成波导报「断点」' },
      { tag: 'fix', text: '孔洞里那些虚拟的连接线不再被认成波导端面，14.5mm 大版图上的多孔瓦片阵列不再满屏误报' },
      { tag: 'fix', text: '无缝拼接的同一块平板被切成几片时，不再两两之间互相报断口' },
      { tag: 'improve', text: '波导端面判定范围收窄到 150nm–4μm，太细的笔画和太大的焊盘都不参与' },
    ],
  },
  {
    version: '1.10.1',
    date: '2026-12-03',
    items: [
      { tag: 'fix', text: '只检查当前视野时，几毫米外的违规不再混进来，点开定位不会把镜头甩飞' },
      { tag: 'fix', text: '视野外更严重的问题不再盖掉视野里的，放大检查更准' },
      { tag: 'fix', text: '底部图层条挡住的那一条不再算进检查范围' },
      { tag: 'improve', text: '结果里会写明本次实际检查的范围，比如「当前视野 20×15 μm」' },
    ],
  },
  {
    version: '1.10.0',
    date: '2026-12-03',
    items: [
      { tag: 'new', text: 'DRC 新增「波导断点」检查：能查出波导断开、接头错位、差一点没接上器件' },
      { tag: 'new', text: '断点结果单独一类，带青色标记，可点「断点 N」只看这一类并逐条跳过去' },
      { tag: 'new', text: '最大断口距离可自己设（默认 1 μm），三档工艺预设各带推荐值' },
      { tag: 'improve', text: '芯片边缘朝外的开放端口不算断点；宽于设定上限的大块结构不参与判断' },
    ],
  },
  {
    version: '1.9.2',
    date: '2026-12-03',
    items: [
      { tag: 'fix', text: '十几毫米宽的大版图右侧边缘，孔壁明明够宽却报「线宽不足」，已不再误报' },
      { tag: 'fix', text: '大版图远端量到的宽度不再只剩半截（250 nm 不会再读成 115 nm）' },
      { tag: 'fix', text: '测距结果还留在屏幕上时，DRC 导航条不再压住测距读数' },
    ],
  },
  {
    version: '1.9.1',
    date: '2026-12-03',
    items: [
      { tag: 'fix', text: '光子晶体圆孔阵列里，孔壁实际够宽却报「线宽不足」，现在不再误报' },
      { tag: 'fix', text: '检查只框住一小块时，边缘接壤的相邻块会一起参与量测，不再把拼接缝当窄线' },
      { tag: 'fix', text: '圆孔密集处孔洞之间的虚拟连接线不再被当成真的边界' },
    ],
  },
  {
    version: '1.9.0',
    date: '2026-12-03',
    items: [
      { tag: 'new', text: '加了轻量化 DRC 检查：最小线宽、最小间距、尖角、指定层重叠' },
      { tag: 'new', text: '检查过程实时显示进度，支持切到后台继续浏览，也可随时停止' },
      { tag: 'new', text: '点违规项直接跳到版图上高亮，能一条条往下巡检' },
      { tag: 'improve', text: '大文件里的小单元不再被迫降成单精度，1 nm 间隙不会读成 2 nm' },
      { tag: 'improve', text: '超过 41 层的引用不再整层丢失，超限会在页头明确标出' },
      { tag: 'improve', text: '标注和区域书标记到「文件 + 单元」，不同版图之间不再互相挤掉' },
      { tag: 'fix', text: '测距不再误吸到孔洞接缝边；画面被简化时会明确提示' },
      { tag: 'fix', text: '删文件失败不留幽灵记录；首页搜索不会因为删了文件而卡住' },
    ],
  },
  {
    version: '1.8.1',
    date: '2026-12-03',
    items: [
      { tag: 'fix', text: '底部图层条里的彩色胶囊之前被顶到上边缘、边框被裁，现在和两侧按钮齐平' },
      { tag: 'fix', text: '比例尺和右下角按钮改为与图层条左右对齐，底部不再错落拥挤' },
    ],
  },
  {
    version: '1.8.0',
    date: '2026-12-03',
    items: [
      { tag: 'new', text: '右上角加了缩略导航图，随时能看到当前视野在整颗芯片的哪个位置' },
      { tag: 'new', text: '直接在缩略图上点或拖，主视野就跟着跳过去' },
      { tag: 'new', text: '图层面板改成底部抽屉，收起时留一条薄条，点色块直接开关层' },
      { tag: 'improve', text: '抽屉上滑展开、下滑收起；有隐藏层时右侧一键「全显」' },
      { tag: 'improve', text: '放大很深时视野框会缩成小圆点，不会消失找不着' },
    ],
  },
  {
    version: '1.7.1',
    date: '2026-12-02',
    items: [
      { tag: 'fix', text: '同一版图里不同图层颜色不再重复（之前 9 层只分出 6 种颜色）' },
      { tag: 'improve', text: '色板从 16 色扩到 23 色，层号间隔 4 / 16 / 20 / 100 这种也躲得开' },
    ],
  },
  {
    version: '1.7.0',
    date: '2026-12-02',
    items: [
      { tag: 'new', text: '拉个框直接把那块放大到合适大小，不用反复捏合找位置' },
      { tag: 'new', text: '可以把常用区域存成书签，下次点一下就回到那个视野' },
      { tag: 'new', text: '右下角「⊞ 区域」入口，没存过就直接拉框，存过就出列表' },
      { tag: 'improve', text: '拉框时实时显示选区尺寸；小于 16px 的误触自动忽略' },
      { tag: 'improve', text: '区域可改名、删除，点「全图」随时回到整张' },
    ],
  },
  {
    version: '1.6.0',
    date: '2026-12-02',
    items: [
      { tag: 'new', text: '可以在版图上手写圈注、加文字备注，跟着缩放平移锁定位置' },
      { tag: 'new', text: '橡皮涂抹或点按擦除，支持 30 步撤销、一键隐藏和清空' },
      { tag: 'new', text: '标注按「文件 + 单元」自动保存，关掉重开还在；删文件时一起清掉' },
      { tag: 'improve', text: 'SVG 降级模式下也能看到手写笔迹，圆头收边' },
      { tag: 'improve', text: '手写时双指仍可缩放平移，误触的半笔会自动取消' },
    ],
  },
  {
    version: '1.5.1',
    date: '2026-12-01',
    items: [
      { tag: 'fix', text: '100 MB 级大文件在 iOS 上读不进来，改为分块流式读取，内存不再整份驻留' },
      { tag: 'fix', text: '一排小圆孔用切线连成整块时，缩小或抽稀会拉出斜线、圆孔变形' },
      { tag: 'fix', text: '同层的微小图形与大多边形重叠处会挖出白色小方块' },
      { tag: 'improve', text: '打开大文件时显示「读取解析 XX%」，不再干等' },
    ],
  },
  {
    version: '1.5.0',
    date: '2026-12-01',
    items: [
      { tag: 'new', text: '顶层单元超过 5 个也能全部选到，还能按名字搜' },
      { tag: 'new', text: '重开文件直接回到上次的单元、视野、缩放、隐藏图层和线框' },
      { tag: 'new', text: '测量结果复制成三行摘要，带文件名、单元名和吸附层号，方便贴到群里' },
      { tag: 'new', text: '首页最近看过的文件置顶，文件多了可以按名字搜' },
      { tag: 'new', text: '点文件名可查看完整版图信息（尺寸 / 层数 / 图形数 / 单元）' },
      { tag: 'new', text: '退出「仅看」会恢复你原来隐藏的那几层，不再一律全显' },
      { tag: 'improve', text: '同一工艺层在不同版图里用同一个颜色' },
      { tag: 'improve', text: '小屏字号加大、灰字加深，「适应」改叫「全图」更好懂' },
    ],
  },
  {
    version: '1.4.0',
    date: '2026-12-01',
    items: [
      { tag: 'new', text: '一个文件里有多个顶层单元时，顶栏可切换查看，芯片和测试结构不再叠在一起' },
      { tag: 'new', text: '打开被截断或不完整的 GDS 会明确提示原因，只展示已恢复的部分' },
      { tag: 'fix', text: '路径端帽按规范解析：圆头 / 半宽方头 / 自定义延伸，之前完全没读到' },
      { tag: 'fix', text: '镜像单元与本体重叠处不再出现空白缺口' },
      { tag: 'fix', text: '200 万顶点以内改用双精度坐标，远端 1 nm 间隙不再被量化成 2 nm' },
      { tag: 'improve', text: '测量时在起点附近轻点也能放下终点，不用先挪开' },
      { tag: 'improve', text: '采样态下图层次显示已显/总数，测距读数标注 ≈ 近似' },
    ],
  },
  {
    version: '1.3.0',
    date: '2026-11-30',
    items: [
      { tag: 'improve', text: '图层面板改成悬浮卡片，关层/仅看时能直接看到版图实时变化' },
      { tag: 'improve', text: '收起面板不再重建画布，切换零闪烁；深底时卡片也跟着变暗' },
    ],
  },
  {
    version: '1.2.1',
    date: '2026-11-30',
    items: [
      { tag: 'fix', text: '版本号统一：小程序里显示的与微信里看到的是同一个号' },
    ],
  },
  {
    version: '1.2.0',
    date: '2026-11-30',
    items: [
      { tag: 'new', text: '画布可切换深/浅底色，右下角按钮，会记住选择' },
      { tag: 'new', text: '图层「仅看」独显：只看某一层，再点一次恢复全部' },
      { tag: 'new', text: '测量读数点击即可复制，方便贴给别人' },
      { tag: 'improve', text: '图层多时可一键「全显」，底栏会提示有几层被隐藏' },
      { tag: 'improve', text: '亚百纳米尺寸读数保留小数，如 33.5 nm' },
      { tag: 'improve', text: '首页显示本机文件总占用大小' },
      { tag: 'fix', text: '解析提示不再遮挡测距栏，边缘读数不再被裁掉' },
    ],
  },
  {
    version: '1.1.2',
    date: '2026-11-30',
    items: [
      { tag: 'new', text: '测距支持垂直吸附，量波导宽度和耦合间隙更准' },
      { tag: 'new', text: '「⊥ 垂直 / 自由」一键切换' },
      { tag: 'improve', text: '去掉逐点补方块，弯曲波导边缘更干净' },
    ],
  },
  {
    version: '1.1.0',
    date: '2026-11-30',
    items: [
      { tag: 'new', text: '两点测距，带顶点吸附和动态比例尺' },
      { tag: 'improve', text: '拖动时复用缓存画面，缩放更跟手' },
      { tag: 'improve', text: '同一像素上的重复图形只画一次，全览体积降约六成' },
    ],
  },
  {
    version: '1.0.0',
    date: '2026-11-30',
    items: [
      { tag: 'new', text: '本机解析 GDSII，不上传、不联网' },
      { tag: 'new', text: '双指缩放、单指平移、图层开关、线框模式' },
      { tag: 'new', text: '千万级顶点版图直接打开，不做采样' },
    ],
  },
];

/** 类型标签的展示文案 */
const TAG_TEXT = {
  new: '新功能',
  improve: '改进',
  fix: '修复',
};

function getReleases() {
  return RELEASES;
}

/** 最近一个版本 */
function getLatest() {
  return RELEASES[0];
}

/** 把某个版本里的 new 项抽成一句话列表 */
function featuresOf(release) {
  if (!release) return [];
  const out = [];
  for (let i = 0; i < release.items.length; i++) {
    if (release.items[i].tag === 'new') out.push(release.items[i].text);
  }
  return out;
}

function readSeen() {
  try {
    const v = wx.getStorageSync(SEEN_KEY);
    return typeof v === 'string' ? v : '';
  } catch (e) {
    return '';
  }
}

function markSeen(version) {
  const v = version || (RELEASES[0] && RELEASES[0].version) || '';
  try {
    wx.setStorageSync(SEEN_KEY, v);
  } catch (e) {
    // storage 不可用时忽略：提醒条下次还会出现，不影响功能
  }
  return v;
}

/**
 * 是否有需要提醒的新功能
 *
 * 用语义版本比较（不是上传版本）：上传版本每次打包都变，
 * 会让人每装一次就收到一次提醒；语义版本只在真有新功能时才动。
 *
 * 用户跳过了几个版本也不会漏：从最新版往回收集，一直到他已经看过的那个版本。
 *
 * @param {string} current 当前语义版本
 * @returns {null | {date, count, features: string[]}}
 */
function getNotice(current) {
  const latest = RELEASES[0];
  if (!latest) return null;
  const cur = current || latest.version;
  const seen = readSeen();

  // 首次安装：静默记住，不弹提醒
  if (!seen) {
    markSeen(cur);
    return null;
  }
  if (seen === cur) return null;

  // 累积「从最新版到已读版之间」所有新功能
  const features = [];
  for (let i = 0; i < RELEASES.length; i++) {
    const rel = RELEASES[i];
    if (rel.version === seen) break;
    for (let k = 0; k < rel.items.length; k++) {
      if (rel.items[k].tag === 'new') features.push(rel.items[k].text);
    }
  }

  if (!features.length) {
    // 之间只有修复和改进，不打扰
    markSeen(cur);
    return null;
  }
  return { date: latest.date, count: features.length, features: features };
}

/** 这个版本有几条新功能（给更新日志标题上的小徽标用） */
function countNew(release) {
  return featuresOf(release).length;
}

module.exports = {
  TAG_TEXT,
  getReleases,
  getLatest,
  getNotice,
  markSeen,
  countNew,
};
