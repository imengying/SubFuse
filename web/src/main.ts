/** 入口：引入样式并启动应用。 */
import './style/theme.css'
import './style/app.css'
import { bootApp } from './app'

const root = document.getElementById('app') ?? document.body
bootApp(root)
