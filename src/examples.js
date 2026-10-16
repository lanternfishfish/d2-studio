/** 内置示例，用来演示 D2 的常见写法。 */
export const EXAMPLES = [
  {
    id: 'quickstart',
    name: '快速上手',
    source: `# 最基础的 D2：用 -> 连起两个节点
direction: right

客户端 -> 服务端: 请求
服务端 -> 数据库: 查询
服务端 -> 数据库: 写入
数据库 -> 服务端: 结果
服务端 -> 客户端: 响应

# 给节点加标签与形状
服务端: Web 服务 {
  shape: hexagon
  style.fill: "#eef2ff"
  style.stroke: "#6366f1"
}
`,
  },

  {
    id: 'microservice',
    name: '微服务架构',
    source: `direction: right

用户: { shape: person }

接入层: 接入层 {
  style.fill: "#f5f3ff"
  style.stroke: "#8b5cf6"
  网关: API 网关
  静态资源: CDN
}

业务服务: 业务服务 {
  style.fill: "#eff6ff"
  style.stroke: "#3b82f6"
  用户服务
  订单服务
  支付服务
}

数据层: 数据层 {
  style.fill: "#ecfdf5"
  style.stroke: "#10b981"
  缓存: Redis { shape: cylinder }
  主库: PostgreSQL { shape: cylinder }
  消息: Kafka { shape: queue }
}

用户 -> 接入层.网关: HTTPS
接入层.网关 -> 业务服务.用户服务: gRPC
接入层.网关 -> 业务服务.订单服务: gRPC
业务服务.订单服务 -> 业务服务.支付服务: 扣款
业务服务.用户服务 -> 数据层.缓存: 读
业务服务.订单服务 -> 数据层.主库: 写
业务服务.订单服务 -> 数据层.消息: 发布事件
`,
  },

  {
    id: 'sequence',
    name: '请求时序图',
    source: `shape: sequence_diagram

用户 -> 浏览器: 打开页面
浏览器 -> 网关: GET /api/cart
网关 -> 会话服务: 校验 Token
会话服务 -> 网关: 200 OK
网关 -> 购物车服务: 查询购物车
购物车服务 -> 缓存: GET cart:42
缓存 -> 购物车服务: 命中
购物车服务 -> 网关: 商品列表
网关 -> 浏览器: JSON
浏览器 -> 用户: 渲染页面
`,
  },

  {
    id: 'database',
    name: '数据库表关系',
    source: `direction: right

users: 用户表 {
  shape: sql_table
  id: int { constraint: primary_key }
  name: varchar
  email: varchar { constraint: unique }
  created_at: timestamp
}

orders: 订单表 {
  shape: sql_table
  id: int { constraint: primary_key }
  user_id: int { constraint: foreign_key }
  total: decimal
  status: varchar
}

order_items: 订单明细 {
  shape: sql_table
  id: int { constraint: primary_key }
  order_id: int { constraint: foreign_key }
  sku: varchar
  qty: int
}

users.id <-> orders.user_id: 一对多
orders.id <-> order_items.order_id: 一对多
`,
  },

  {
    id: 'class',
    name: '类图',
    source: `direction: down

# 注意：节点名不能叫 shape/Shape —— 那是 D2 的保留字段
图形: {
  shape: class
  +name: string
  +color: string
  +area(): float
  +draw(): void
}

圆形: {
  shape: class
  +radius: float
  +area(): float
}

矩形: {
  shape: class
  +width: float
  +height: float
  +area(): float
}

圆形 -> 图形: 继承
矩形 -> 图形: 继承
`,
  },

  {
    id: 'shapes',
    name: '形状与样式',
    source: `direction: down

title: **D2 形状速览** {
  shape: text
  style.font-size: 26
  style.bold: true
}

形状: {
  grid-rows: 2
  grid-columns: 4
  grid-gap: 30
  矩形: { shape: rectangle }
  圆角: { shape: rectangle; style.border-radius: 20 }
  圆形: { shape: circle }
  椭圆: { shape: oval }
  菱形: { shape: diamond }
  圆柱: { shape: cylinder }
  队列: { shape: queue }
  云: { shape: cloud }
  文档: { shape: document }
  人: { shape: person }
  六边形: { shape: hexagon }
  存储: { shape: stored_data }
}

title -> 形状: { style.stroke-dash: 4; style.stroke: "#94a3b8" }
`,
  },
];

export const DEFAULT_SOURCE = `direction: right

# 在这里写 D2，右侧实时预览
客户端 -> 网关: HTTPS
网关 -> 用户服务
网关 -> 订单服务
用户服务 -> 数据库: { shape: cylinder }
订单服务 -> 数据库
`;
