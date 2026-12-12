      *================================================================*
      * INTREC   -  INTEREST CALCULATION RESULT (INTCALC INTERFACE)    *
      *================================================================*
       01  INTEREST-RESULT.
           05  INT-AMOUNT              PIC S9(7)V99.
           05  INT-APPLIED-RATE        PIC 9V9(6).
           05  INT-RETURN-CODE         PIC 9(2).
               88  INT-RC-OK                     VALUE 00.
               88  INT-RC-NO-INTEREST            VALUE 04.
               88  INT-RC-INVALID                VALUE 08.
