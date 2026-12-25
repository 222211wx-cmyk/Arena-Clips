// zenith-royal.net sits behind Cloudflare, so the address our proxy sees can be Cloudflare's, shared by many
// visitors. Only then, take the visitor from CF-Connecting-IP (from anyone else that header can be forged).
import net from 'node:net';
const cloudflare = new net.BlockList();   // https://www.cloudflare.com/ips
for (const r of ('173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 '
  + '197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 '
  + '2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32').split(' ')) {
  const [ip, bits] = r.split('/');
  cloudflare.addSubnet(ip, +bits, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}
export function clientIp(req) {
  const peer = String(req.ip || '').replace(/^::ffff:/, ''), real = req.headers['cf-connecting-ip'];
  const fromCf = net.isIP(peer) && cloudflare.check(peer, net.isIPv6(peer) ? 'ipv6' : 'ipv4');
  return fromCf && net.isIP(real) ? real : req.ip;
}
