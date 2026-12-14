#!/bin/sh
set -eu

uid="${1:?missing uid}"
gid="${2:?missing gid}"
shift 2

# Trusted bootstrap PATH includes firewall administration binaries. The final
# candidate PATH is reset after capabilities and identity are dropped.
PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export PATH

case "$uid:$gid" in
  *[!0-9:]*|:*|*:) echo "invalid uid/gid" >&2; exit 64 ;;
esac

for tool in iptables ip6tables setpriv; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "missing required egress tool: $tool" >&2
    exit 65
  }
done

# Candidate traffic is deny-by-default. It may talk to itself over loopback,
# resolve through explicit public DNS, and reach public HTTP(S) endpoints only.
iptables -w 2 -F OUTPUT
iptables -w 2 -F INPUT
iptables -w 2 -F FORWARD
iptables -w 2 -P OUTPUT DROP
iptables -w 2 -P INPUT DROP
iptables -w 2 -P FORWARD DROP

iptables -w 2 -A OUTPUT -o lo -j ACCEPT
iptables -w 2 -A INPUT -i lo -j ACCEPT
iptables -w 2 -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -w 2 -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

for cidr in \
  0.0.0.0/8 \
  10.0.0.0/8 \
  100.64.0.0/10 \
  127.0.0.0/8 \
  169.254.0.0/16 \
  172.16.0.0/12 \
  192.0.0.0/24 \
  192.0.2.0/24 \
  192.88.99.0/24 \
  192.168.0.0/16 \
  198.18.0.0/15 \
  198.51.100.0/24 \
  203.0.113.0/24 \
  224.0.0.0/4 \
  240.0.0.0/4
do
  iptables -w 2 -A OUTPUT -d "$cidr" -j REJECT
done

for dns in 1.1.1.1 8.8.8.8; do
  iptables -w 2 -A OUTPUT -p udp -d "$dns" --dport 53 -j ACCEPT
  iptables -w 2 -A OUTPUT -p tcp -d "$dns" --dport 53 -j ACCEPT
done

iptables -w 2 -A OUTPUT -p tcp -m multiport --dports 80,443 -j ACCEPT

# IPv6 remains fully local-only for now. This avoids IPv6/link-local bypasses
# while the policy and E2E suite are deliberately IPv4-public-web scoped.
ip6tables -w 2 -F OUTPUT
ip6tables -w 2 -F INPUT
ip6tables -w 2 -F FORWARD
ip6tables -w 2 -P OUTPUT DROP
ip6tables -w 2 -P INPUT DROP
ip6tables -w 2 -P FORWARD DROP
ip6tables -w 2 -A OUTPUT -o lo -j ACCEPT
ip6tables -w 2 -A INPUT -i lo -j ACCEPT

# Firewall setup is trusted bootstrap work only. The candidate starts after all
# capabilities are removed and cannot rewrite its own network policy.
exec setpriv \
  --no-new-privs \
  --reuid="$uid" \
  --regid="$gid" \
  --clear-groups \
  --bounding-set=-all \
  --inh-caps=-all \
  --ambient-caps=-all \
  -- /usr/bin/env PATH="/deps/node_modules/.bin:/usr/local/bin:/usr/bin:/bin" "$@"
