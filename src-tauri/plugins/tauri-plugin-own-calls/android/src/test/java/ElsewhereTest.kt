package chat.dirac.owncalls

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.ServerSocket
import java.net.SocketAddress
import java.net.URI
import java.net.UnknownHostException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ElsewhereTest {
  /** A server on this device that answers each request with [answer]; how many came. */
  private class Server(answer: (Int) -> String) : AutoCloseable {
    private val socket = ServerSocket(0, 9, InetAddress.getByName("127.0.0.1"))
    val port = socket.localPort
    val came = AtomicInteger()

    init {
      thread(isDaemon = true) {
        while (true) {
          val one = try { socket.accept() } catch (error: Exception) { return@thread }
          came.incrementAndGet()
          val lines = one.getInputStream().bufferedReader()
          while (lines.readLine().orEmpty().isNotEmpty()) Unit
          one.getOutputStream().write(answer(port).toByteArray())
          one.close()
        }
      }
    }

    override fun close() = socket.close()
  }

  /** What becomes of a connection like LiveKit's. */
  private fun open(way: Elsewhere, url: String): Result<Int> {
    val end = CompletableFuture<Result<Int>>()
    way.client.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        end.complete(response?.let { Result.success(it.code) } ?: Result.failure(t))
      }
    })
    return end.get(20, TimeUnit.SECONDS)
  }

  private val ok = { _: Int -> "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n" }

  @Test
  fun `a name that leads to this device is not connected to`() = Server(ok).use { server ->
    val refused = open(Elsewhere { false }, "ws://localhost:${server.port}/rtc").exceptionOrNull()
    assertTrue("$refused", refused is UnknownHostException)
    assertEquals(0, server.came.get())
  }

  @Test
  fun `the addresses asked about are the ones of the name`() {
    val asked = mutableListOf<InetAddress>()
    val found = Elsewhere { asked += InetAddress.getByAddress(it); true }.checked("localhost")
    assertEquals(found.toSet(), asked.toSet())
    assertTrue(found.isNotEmpty() && found.all { it.isLoopbackAddress })
  }

  @Test
  fun `one bad address of several is enough`() {
    var first = true
    val way = Elsewhere { first.also { first = false } }
    // Either this device's name has two addresses, or its one is refused the second time.
    if (way.lookup1()) assertThrows(UnknownHostException::class.java) { way.checked("localhost") }
  }

  private fun Elsewhere.lookup1() = try { checked("localhost"); true } catch (error: UnknownHostException) { false }

  @Test
  fun `an address by number is checked too`() = Server(ok).use { server ->
    val refused = open(Elsewhere { false }, "ws://127.0.0.1:${server.port}/rtc").exceptionOrNull()
    assertTrue("$refused", refused is UnknownHostException)
    assertEquals(0, server.came.get())
  }

  @Test
  fun `behind a proxy the name asked for is checked and not the proxy's`() = Server(ok).use { proxy ->
    // On this device, as a proxy may be.
    val at = object : ProxySelector() {
      override fun select(uri: URI?) =
        listOf(Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("localhost", proxy.port)))
      override fun connectFailed(uri: URI?, address: SocketAddress?, error: IOException?) = Unit
    }
    val way = Elsewhere(at) { !InetAddress.getByAddress(it).isLoopbackAddress }
    val refused = open(way, "ws://localhost:1/rtc").exceptionOrNull()
    assertTrue("$refused", refused is UnknownHostException)
    assertEquals(0, proxy.came.get())
    // 192.0.2.1 is nobody's: only the proxy can have answered for it.
    val other = Elsewhere(at) { !InetAddress.getByAddress(it).isLoopbackAddress }
    assertEquals(200, open(other, "ws://192.0.2.1/rtc").getOrThrow())
    assertEquals(1, proxy.came.get())
  }

  @Test
  fun `no redirect is followed`() = Server(ok).use { other ->
    val to = { _: Int ->
      "HTTP/1.1 302 Found\r\nlocation: http://localhost:${other.port}/\r\ncontent-length: 0\r\n\r\n"
    }
    Server(to).use { server ->
      assertEquals(302, open(Elsewhere { true }, "ws://localhost:${server.port}/rtc").getOrThrow())
      assertEquals(0, other.came.get())
    }
  }
}
