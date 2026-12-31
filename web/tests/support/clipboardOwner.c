// Takes the clipboard with the given types, as a program does in which
// something was copied, and keeps it until it is ended:
//   clipboardOwner <type>=<file with the content> ...
// It prints "owned" once it has it. A Wayland compositor gives the clipboard
// only to a window in answer to a key, so there it opens a window that waits
// for one. For support/desktopPaste.mjs.
#include <gtk/gtk.h>
#include <string.h>

#define MOST 16
static GtkTargetEntry types[MOST];
static char *contents[MOST];
static gsize lengths[MOST];
static guint count;

static void give(GtkClipboard *clipboard, GtkSelectionData *data, guint info, gpointer unused) {
  gtk_selection_data_set(data, gdk_atom_intern(types[info].target, FALSE), 8,
                         (const guchar *)contents[info], (gint)lengths[info]);
}

static void lost(GtkClipboard *clipboard, gpointer unused) { gtk_main_quit(); }

static void take(void) {
  if (gtk_clipboard_set_with_data(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), types, count, give,
                                  lost, NULL)) {
    puts("owned");
    fflush(stdout);
  }
}

static gboolean pressed(GtkWidget *window, GdkEvent *event, gpointer unused) {
  take();
  return TRUE;
}

int main(int argc, char **argv) {
  gtk_init(&argc, &argv);
  for (int i = 1; i < argc && count < MOST; i++) {
    char *file = strrchr(argv[i], '='); // a type can have one: charset=utf-8
    if (!file) return 2;
    *file++ = 0;
    if (!g_file_get_contents(file, &contents[count], &lengths[count], NULL)) return 2;
    types[count].target = argv[i];
    types[count].info = count;
    count++;
  }
  if (strstr(G_OBJECT_TYPE_NAME(gdk_display_get_default()), "Wayland")) {
    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(window), "clipboard owner");
    g_signal_connect(window, "key-press-event", G_CALLBACK(pressed), NULL);
    gtk_widget_show_all(window);
  } else {
    take();
  }
  gtk_main();
  return 0;
}
