package chat.dirac.owncalls

import java.net.InetAddress
import java.net.ProxySelector
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap
import okhttp3.Dns
import okhttp3.OkHttpClient

// The way to a media server that somebody else names: the very addresses it
// connects to are checked, all of a name's, and what it answers leads nowhere
// else. Through the system's proxy, which resolves the name itself, the name
// is looked up here in advance, as the backend does; the proxy is the user's
// own choice and may be anywhere.
internal class Elsewhere(
  proxies: ProxySelector? = null, private val isPublic: (ByteArray) -> Boolean
) : Dns {
  // What was asked for. Any other name that is looked up is the proxy's.
  private val asked = ConcurrentHashMap.newKeySet<String>()

  val client: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .dns(this)
      .followRedirects(false)
      .followSslRedirects(false)
      .apply { proxies?.let(::proxySelector) }
      .addInterceptor { chain ->
        val host = chain.request().url.host
        asked += host
        checked(host)
        chain.proceed(chain.request())
      }
      .build()
  }

  override fun lookup(hostname: String): List<InetAddress> =
    if (hostname in asked) checked(hostname) else Dns.SYSTEM.lookup(hostname)

  // Also an address by number, which is looked up without asking anybody.
  fun checked(host: String): List<InetAddress> {
    val found = Dns.SYSTEM.lookup(host)
    if (found.isEmpty() || found.any { !isPublic(it.address) }) throw UnknownHostException("not a public address")
    return found
  }
}
