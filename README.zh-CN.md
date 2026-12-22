# ASSIFT - 简易相似图片查找工具

[English](README.md) | [中文](README.zh-CN.md)

基于感知哈希的相似图片查找工具

## 功能

- 以文件夹为基础的图片相似性计算+比较
- 相似图片自动分组+标记
- 相似图片下载+永久删除
- 内置图片预览功能

## 快速开始

### 环境要求

- windows 10+
- Node.js 20+
- npm

### 运行便携版

```
release版面下载ASSIFT-VERSION-protable.exe并运行

如遇到无法启动，尝试以管理员权限启动

或

下载启动器：ASSIFT-optional-launcher.exe，放置于同级目录并运行
```

### 在浏览器运行

```
git clone https://github.com/SSSSShogun/ASSIFT-A-simple-similar-image-finding-tool.git

npm install

npm run build

npm start

在浏览器访问 http://localhost:3000 / http://127.0.0.1:3000
```

### 生成便携版

```
npm install

npm run release

npm run release-launcher (可选，生成启动器)
```

### 使用

#### 输入区

![输入](./docs/输入.png)

- 点击“添加文件夹”添加图片
- 点击菜单图标查看/移除文件夹
- 点击语言缩写切换中/英文
- 点击图片缩略图显示原图

#### 结果区

![输入](./docs/结果.png)

- 点击“配置”更改采样尺寸、相似阈值等参数
- 点击“计算相似”开始计算
- 手动点击相似组图片的右下角将图片标记为已选择
- 点击“自动标记”按文件要素自动标记相似图片
- “清除选择”会将所有图片标记为未选择
- “下载所选“会下载所有已选择图片
- “删除所选”会永久删除所选图片，不进入回收站，不可恢复。

## 性能

测试在 win10 21h2 虚拟机中进行，6GB内存 4核心。宿主机为 14700k@4.8Ghz关超线程，32GB DDR4@3866Mhz；工具使用至多8个worker

- 未加载任何图片时内存占用约88MB
- 加载2750张图片共6.2GB，完成缩略图加载用时33s，缩略图完全加载后占用约163MB；
- 以128（最大）采样大小计算相似性，占用同上，耗时约68秒。长时内存占用约320MB，短暂出现过500MB、900MB峰值。

注：在异构处理器上，windows默认电源设置可能让计算跑在小核心上，更改电源计划或将终端/应用置于前台可能解决。

## TODO

- 自动选择要素添加文件夹名
- 缩略图/Phash计算优化
- 实现删除进入回收站
- 菜单中加入清空缓存选项
- ......

## ChangeLog

- 1.1.0

  实现了phash的缓存

  更好的操作完成提示

- 1.0.2

  优化缩略图生成与缓存的效率
  
- 1.0.1

  修复一个可能导致文件持续被占用的bug。

- 1.0.0

  新增便携版应用(Electron)

- Initial release

  基础网页版应用

## 许可

MIT License
