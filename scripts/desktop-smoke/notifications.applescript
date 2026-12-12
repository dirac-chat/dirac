-- What the Mac smoke does on macOS' own screen, outside the app. The runner's
-- shell may drive System Events.
--   away          Dirac hidden, the Finder in front
--   front         the name of the app in front
--   tree          what the notification center shows, for a look at a failure
--   allow         answers macOS' question whether Dirac may notify
--   find <text>   whether a notification on screen says the text
--   click <text>  clicks it
on textOf(e)
	set said to ""
	tell application "System Events"
		try
			set said to said & (value of e as text) & " "
		end try
		try
			set said to said & (description of e as text) & " "
		end try
		try
			set said to said & (name of e as text) & " "
		end try
	end tell
	return said
end textOf

on shown()
	set found to {}
	-- macOS starts the process with the first thing it has to show.
	tell application "System Events"
		repeat with p in (processes whose bundle identifier is "com.apple.notificationcenterui")
			repeat with w in windows of p
				try
					set found to found & (entire contents of w)
				end try
			end repeat
		end repeat
	end tell
	return found
end shown

on run argv
	set what to item 1 of argv
	if what is "away" then
		do shell script "open -a Finder"
		tell application "System Events" to set visible of process "Dirac" to false
		delay 1
		return "away"
	else if what is "front" then
		tell application "System Events" to return name of first process whose frontmost is true
	else if what is "tree" then
		set out to ""
		repeat with e in shown()
			tell application "System Events"
				set line_ to ""
				try
					set line_ to (role of e) & "/" & (subrole of e as text)
				end try
				try
					repeat with a in actions of e
						set line_ to line_ & " [" & (description of a) & "]"
					end repeat
				end try
			end tell
			set out to out & line_ & " " & my textOf(e) & linefeed
		end repeat
		return out
	else if what is "allow" then
		repeat 40 times
			repeat with e in shown()
				tell application "System Events"
					try
						if (role of e) is "AXButton" and (name of e) is "Allow" then
							click e
							return "allowed by its button"
						end if
					end try
					try
						repeat with a in actions of e
							if (description of a) is "Allow" then
								perform a
								return "allowed by its action"
							end if
						end repeat
					end try
				end tell
			end repeat
			delay 0.5
		end repeat
		return "not asked"
	else
		set wanted to item 2 of argv
		set tries to 16
		if what is "find" then set tries to 1
		repeat tries times
			set all_ to shown()
			repeat with e in all_
				if my textOf(e) contains wanted then
					if what is "find" then return "found"
					tell application "System Events"
						repeat with g in all_
							try
								if (subrole of g as text) starts with "AXNotificationCenter" and (my textOf(g) contains wanted or (count of all_) < 12) then
									perform action "AXPress" of g
									return "pressed " & (subrole of g as text)
								end if
							end try
						end repeat
						set {x, y} to position of e
						set {w, h} to size of e
						click at {x + w / 2, y + h / 2}
						return "clicked"
					end tell
				end if
			end repeat
			delay 0.5
		end repeat
		if what is "find" then return "nothing"
		error "no notification says: " & wanted
	end if
end run
