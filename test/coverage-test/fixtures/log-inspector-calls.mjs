import { Session } from 'node:inspector/promises'

const post = Session.prototype.post

Session.prototype.post = function (method, ...args) {
  console.log(`[inspector] ${method}`)
  return post.call(this, method, ...args)
}
