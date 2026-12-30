import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import lodash from "lodash"
import Data from "../components/Data.js"
import puppeteer from "../../../lib/puppeteer/puppeteer.js"

const plugin = "xiaoyao-cvs-plugin"

const _path = process.cwd()

export async function render(app = "", tpl = "", data = {}, imgType = "jpeg") {
  // 在data中保存plugin信息
  data._plugin = plugin
  if (lodash.isUndefined(data._res_path)) {
    data._res_path = `../../../../../plugins/${plugin}/resources/`
  }
  if (imgType == "png") {
    data.omitBackground = true
  }
  data.imgType = imgType
  Data.createDir(_path + "/data/", `html/${plugin}/${app}/${tpl}`)
  // 需要固定文件名的场景由调用方显式传 saveId；没传时必须逐次唯一。
  // 宿主先同步写 HTML 再异步 page.goto 读取，且没有渲染队列——
  // 固定标识（以前默认用 tpl）的并发渲染会互相覆盖同一份 HTML，
  // 扫码登录时会串二维码、串账号。
  data.saveId = data.saveId || data.save_id || randomUUID()
  data.tplFile = `./plugins/${plugin}/resources/${app}/${tpl}.html`
  data.pluResPath = data._res_path
  data.pageGotoParams = {
    waitUntil: "networkidle0"
  }
  try {
    return await puppeteer.screenshot(`${plugin}/${app}/${tpl}`, data)
  } finally {
    // 宿主生成的 HTML 落在 temp/html/<name>/<saveId>.html，
    // 唯一标识的产物用完即删，避免按人/按次无限堆积。
    try {
      fs.unlinkSync(path.join(_path, "temp", "html", plugin, app, tpl, `${data.saveId}.html`))
    } catch {}
  }
}

export function getRender() {
  return render
}
