# Seismic Realtime Monitor

一个纯前端、单 HTML 文件的日本与中国地震监控页面，适合本地运行。

## 运行

需要 Python 3：

```bash
python3 serve.py
```

然后打开：

```text
http://127.0.0.1:8741/earthquake-monitor.html
```

也可以直接用浏览器打开 `earthquake-monitor.html`，但本地 HTTP 服务通常更稳定。

## 数据源

- 日本：P2P地震情報 WebSocket 与历史 API，数据来自日本地震观测网络
- 中国：CENC 数据，经 wolfx.jp 聚合接口提供
- 地图：Leaflet.js 与 CartoDB 深色底图

中国数据接口的更新速度取决于上游数据源；页面中的震度范围为估算值，仅供参考。

## 主要功能

- 日本实时 WebSocket 推送
- 中国地震定时刷新
- 最近 24 小时地震列表
- 震级颜色和 JMA 震度标记
- 地图震点、自动跟随和 P/S 波动画
- 点击震点查看时间、深度、经纬度
- Web Audio API 提示音

本项目仅供学习和信息展示，不作为应急或灾害判断依据。

## License

本项目采用 [MIT License](LICENSE) 开源。
