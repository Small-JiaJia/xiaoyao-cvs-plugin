import fs from 'node:fs'
import crypto from 'node:crypto'

/**
 * 设备信息存储
 *
 * 米游社把「请求来自哪台设备」当风控信号之一：设备反复变化、或 device_id 与型号对不上，
 * 都比一台稳定的设备更容易被要求验证（retcode 1034）。所以这里按米游社账号（ltuid）
 * 固定一份并落盘：首次生成，之后一律复用，重启、重装都不变。
 *
 * 键用 ltuid 而不是 qq：账号可能被多个 qq 绑定（换号、多群共用、代管），按 qq 分会变成
 * 同账号在多台设备间跳；一个 qq 也可能绑多个账号，共用一个设备同样是错的。
 * qq 侧要查归属看 data/yaml/{qq}-*.yaml，这里只回答「账号用哪台设备」。
 *
 * 只管 device_id / device_name / device_model / device_brand 四项。
 * device_fp 不归这里：它由服务端下发（`/device-fp/api/getFp`），且实测登录类接口既
 * 不校验取值、也不要求存在，缺了照样放行，因此在请求头里固定一个值就够了。
 */

/** 设备型号池：与米游社 App 常见的安卓机型保持一致的形态 */
const DEVICE_MODELS = [
    { model: 'Mi 10', brand: 'Xiaomi' },
    { model: 'Mi 11', brand: 'Xiaomi' },
    { model: 'Redmi K40', brand: 'Redmi' },
    { model: 'PCT-AL10', brand: 'HUAWEI' },
    { model: 'V2049A', brand: 'vivo' },
    { model: 'PDEM10', brand: 'OPPO' },
    { model: 'SM-G9860', brand: 'samsung' },
    { model: 'M2012K11AC', brand: 'Xiaomi' }
]

/** 无账号可用时的全局键 */
const GLOBAL_KEY = '_global'

export default class DeviceStore {
    /**
     * @param {string} dir 设备信息存放目录
     */
    constructor(dir) {
        this.dir = dir
        /** 进程内缓存，避免每次请求都读盘 */
        this.cache = new Map()
        try {
            fs.mkdirSync(dir, { recursive: true })
        } catch (err) {
            Bot.logger.error(`[设备] 创建目录失败 ${dir}：${err.message}`)
        }
    }

    /**
     * 取某个账号的设备信息，没有就生成并落盘
     * @param {string} [ltuid] 米游社账号标识；缺省或非法时用全局设备
     * @returns {{device_id: string, device_name: string, device_model: string, device_brand: string}} 设备信息
     */
    get(ltuid) {
        const key = this.normalizeKey(ltuid)
        if (this.cache.has(key)) return this.cache.get(key)

        const saved = this.read(key)
        if (saved) {
            this.cache.set(key, saved)
            return saved
        }

        const created = this.create(key)
        this.cache.set(key, created)
        this.write(key, created)
        return created
    }

    /**
     * 账号键归一化
     * @param {string} [ltuid] 账号标识
     * @returns {string}
     */
    normalizeKey(ltuid) {
        const str = String(ltuid ?? '').trim()
        return /^\d{3,}$/.test(str) ? str : GLOBAL_KEY
    }

    /**
     * 生成一份稳定的设备信息
     *
     * device_id 与 device_name 由「键 + 固定盐」派生：同一账号永远得到同一份，
     * 文件被误删也能复原，不会因为重装插件就让已有账号突然换设备。
     * @param {string} key 账号键
     * @returns {object}
     */
    create(key) {
        // 型号按账号固定挑一个，不要每次随机，否则一次重启就是换机
        const seed = this.digest(key)
        const picked = DEVICE_MODELS[parseInt(seed.slice(0, 8), 16) % DEVICE_MODELS.length]
        // device_name 是「用户给设备起的名字」，App 里是 1~10 位字母数字。
        // 这里取 3~10 位：单字符（如 "0"）合法但不像人起的名字
        const nameLen = (parseInt(seed.slice(8, 10), 16) % 8) + 3
        return {
            device_id: this.digest(`mhy-device-id:${key}`).toUpperCase().slice(0, 32),
            device_name: this.digest(`mhy-device-name:${key}`).replace(/[^a-z0-9]/g, '').slice(0, nameLen) || 'mihoyo',
            device_model: picked.model,
            device_brand: picked.brand
        }
    }

    /**
     * 摘要
     * @param {string} str 输入
     * @returns {string} hex
     */
    digest(str) {
        return crypto.createHash('sha256').update(str).digest('hex')
    }

    /** 设备文件路径 */
    file(key) {
        return `${this.dir}/${key}.json`
    }

    /**
     * 读盘
     * @param {string} key 账号键
     * @returns {object|undefined}
     */
    read(key) {
        const file = this.file(key)
        try {
            if (!fs.existsSync(file)) return undefined
            const data = JSON.parse(fs.readFileSync(file, 'utf8'))
            // device_id 缺失视为文件损坏：它没法从别的字段推回来，只能重建
            if (!data?.device_id) return undefined

            // 老文件缺字段时才派生补齐，且只算一次。
            // device_id 一律沿用文件里的值，绝不重算 —— 重算就是换机
            const nameOk = data.device_name?.length > 1
            const base = !nameOk || !data.device_model || !data.device_brand ? this.create(key) : null
            const merged = {
                device_id: data.device_id,
                // 长度 1 的旧值（如 "0"）不像人起的名字，视为无效重新派生
                device_name: nameOk ? data.device_name : base.device_name,
                device_model: data.device_model || base.device_model,
                device_brand: data.device_brand || base.device_brand
            }
            // 补过字段就顺手写回，否则每次启动都要重算一遍
            if (base) this.write(key, merged)
            return merged
        } catch (err) {
            Bot.logger.warn(`[设备] 读取 ${file} 失败，将重新生成：${err.message}`)
            return undefined
        }
    }

    /**
     * 落盘
     *
     * 先写临时文件再改名，避免进程被打断时留下半截 JSON：
     * 半截文件会让 read() 解析失败、退回重建，device_id 跟着变 —— 那正是要避免的「换机」。
     * @param {string} key 账号键
     * @param {object} data 设备信息
     */
    write(key, data) {
        const file = this.file(key)
        const json = JSON.stringify(data, null, 2)
        const tmp = `${file}.tmp`
        try {
            fs.writeFileSync(tmp, json, 'utf8')
            fs.renameSync(tmp, file)
        } catch (err) {
            // rename 在 Windows 上偶发被占用失败（杀软/编辑器），退回直接覆盖，
            // 内容仍然是完整的，只是少了「不会留下半截文件」这层保护
            try {
                fs.writeFileSync(file, json, 'utf8')
                if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
            } catch (err2) {
                Bot.logger.error(`[设备] 保存失败 ${file}：${err2.message}`)
            }
        }
    }
}
