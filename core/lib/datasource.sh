# agent-workspace data sources: the endpoint of a database on the site that is live now.
#
# Generated next to <org>.env by `./setup datasources`. In a project script:
#   source ~/.agent-workspace/datasources/datasource.sh
#   ds_resolve ledger acme || exit $?   # exports DS_SITE DS_HOST DS_PORT DS_DB DS_USER DS_ENGINE
#   PASSWORD="$(ds_password ledger acme)" || exit $?
# The site is DB_SITE when set, else the first site in declared order whose probe
# answers. Nothing answering, or no host on that site, refuses: never guess a site.

ds__dir() { echo "${AGENT_WORKSPACE_DS:-$HOME/.agent-workspace/datasources}"; }
ds__key() { echo "${1//-/_}"; }
ds__get() { local n="$1"; echo "${!n:-}"; }

ds__load() {
    local dir org="${1:-${DS_ORG_DEFAULT:-}}" files v
    dir="$(ds__dir)"
    if [ -z "$org" ]; then
        files=("$dir"/*.env)
        if [ ! -e "${files[0]}" ]; then
            echo "[datasource] no data sources generated in $dir; run ./setup datasources" >&2
            return 1
        fi
        if [ "${#files[@]}" -gt 1 ]; then
            echo "[datasource] several orgs in $dir; set DS_ORG_DEFAULT or pass the org" >&2
            return 2
        fi
        org="$(basename "${files[0]}" .env)"
    fi
    if [ ! -f "$dir/$org.env" ]; then
        echo "[datasource] $dir/$org.env missing; run ./setup datasources" >&2
        return 1
    fi
    # drop what an earlier load generated so a removed host or another org cannot leak in
    for v in $(compgen -v DS_); do
        case "$v" in DS_ORG | DS_SITES | DS_NAMES | DS_PROBE_[[:lower:]]* | DS_[[:lower:]]*) unset "$v" ;; esac
    done
    # shellcheck source=/dev/null
    source "$dir/$org.env"
}

ds__probe() {
    local t="${DS_PROBE_TIMEOUT:-3}" h="${1%:*}" p="${1##*:}"
    case "$(uname -s)" in
        Darwin) nc -z -G "$t" "$h" "$p" ;;
        *) nc -z -w "$t" "$h" "$p" ;;
    esac >/dev/null 2>&1
}
ds__cache() { echo "${TMPDIR:-/tmp}/agent-workspace-ds-$DS_ORG-$(id -u)"; }
ds__age() { echo $(( $(date +%s) - $(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1") )); }

# Prints the site to use; the cache is skipped when DB_SITE is set.
ds__site() {
    local s cache tried=""
    if [ -n "${DB_SITE:-}" ]; then
        case " $DS_SITES " in *" $DB_SITE "*) echo "$DB_SITE"; return 0 ;; esac
        echo "[datasource] unknown DB_SITE '$DB_SITE' (sites: $DS_SITES)" >&2
        return 2
    fi
    cache="$(ds__cache)"
    if [ -f "$cache" ] && [ -O "$cache" ] && [ "$(ds__age "$cache")" -lt "${DS_CACHE_SECONDS:-60}" ]; then
        s="$(cat "$cache")"
        case " $DS_SITES " in *" $s "*) echo "$s"; return 0 ;; esac
    fi
    if ! command -v nc >/dev/null 2>&1; then
        echo "[datasource] nc not found; install netcat or set DB_SITE" >&2
        return 3
    fi
    for s in $DS_SITES; do
        if ds__probe "$(ds__get "DS_PROBE_$(ds__key "$s")")"; then
            { echo "$s" >"$cache"; } 2>/dev/null
            echo "$s"
            return 0
        fi
        tried="$tried $s $(ds__get "DS_PROBE_$(ds__key "$s")")"
    done
    echo "[datasource] no site answers (tried:$tried); nothing was run" >&2
    return 3
}

ds_resolve() {
    local name="$1" key site hp
    unset DS_SITE DS_HOST DS_PORT DS_DB DS_USER DS_ENGINE
    ds__load "${2:-}" || return $?
    case " $DS_NAMES " in
        *" $name "*) ;;
        *) echo "[datasource] unknown data source '$name' (declared: $DS_NAMES)" >&2; return 2 ;;
    esac
    key="$(ds__key "$name")"
    site="$(ds__site)" || return $?
    hp="$(ds__get "DS_${key}_HOST_$(ds__key "$site")")"
    if [ -z "$hp" ]; then
        echo "[datasource] $name has no host on site $site; nothing was run" >&2
        return 3
    fi
    DS_SITE="$site" DS_HOST="${hp%:*}" DS_PORT="${hp##*:}"
    DS_DB="$(ds__get "DS_${key}_DB")" DS_USER="$(ds__get "DS_${key}_USER")" DS_ENGINE="$(ds__get "DS_${key}_ENGINE")"
    export DS_SITE DS_HOST DS_PORT DS_DB DS_USER DS_ENGINE
    echo "[datasource] $site → $name $hp" >&2
}

ds_password() {
    local path pw
    ds__load "${2:-}" || return $?
    path="$(ds__get "DS_$(ds__key "$1")_PASS")"
    if [ -z "$path" ]; then
        echo "[datasource] $1 has no password path" >&2
        return 2
    fi
    pw="$(pass show "$path" 2>/dev/null)" && pw="${pw%%$'\n'*}" && [ -n "$pw" ] || {
        echo "[datasource] pass show $path failed; nothing was run" >&2
        return 4
    }
    printf '%s\n' "$pw"
}

ds_sites() {
    local s hp
    ds__load "${1:-}" || return $?
    for s in $DS_SITES; do
        hp="$(ds__get "DS_PROBE_$(ds__key "$s")")"
        if ds__probe "$hp"; then echo "$s $hp up"; else echo "$s $hp down"; fi
    done
}

ds_forget() {
    ds__load "${1:-}" || return $?
    rm -f "$(ds__cache)"
}
